// Mock chalk early to prevent ESM issues
jest.mock('chalk', () => {
  const mockChalk = {
    cyan: { bold: (str: string) => str },
    gray: (str: string) => str,
    green: (str: string) => str,
    red: (str: string) => str,
    yellow: (str: string) => str,
  };
  return mockChalk;
});

// Mock conf before importing
const mockData: Record<string, string> = {};

const mockStore = {
  get: jest.fn((key: string) => mockData[key] || ''),
  set: jest.fn((key: string, value: string) => {
    mockData[key] = value;
  }),
};

jest.mock('conf', () => {
  return jest.fn(() => mockStore);
});

// Mock the generated client
jest.mock('../generated', () => ({
  ticketsControllerCreate: jest.fn(),
  ticketsControllerFindAll: jest.fn(),
  ticketsControllerFindByRef: jest.fn(),
  ticketsControllerUpdate: jest.fn(),
  ticketsControllerSoftDelete: jest.fn(),
  ticketsControllerAssign: jest.fn(),
  ticketsControllerVerify: jest.fn(),
  ticketsControllerStart: jest.fn(),
  ticketsControllerStop: jest.fn(),
  ticketsControllerFix: jest.fn(),
  ticketsControllerVerifyFix: jest.fn(),
  ticketsControllerClose: jest.fn(),
  ticketsControllerReject: jest.fn(),
  ticketLinksControllerCreate: jest.fn(),
  ticketLinksControllerFindAll: jest.fn(),
  ticketLinksControllerRemove: jest.fn(),
  labelsControllerAssignLabelFromHttp: jest.fn(),
  labelsControllerRemoveLabelFromHttp: jest.fn(),
  agentsControllerFindBySlug: jest.fn(),
  OpenAPI: { BASE: '', TOKEN: '' },
}));


// Mock config module to use mockData instead of real filesystem
jest.mock('../config', () => ({
  getConfig: jest.fn(() => ({
    apiKey: mockData.apiKey || '',
    apiUrl: mockData.apiUrl || '',
  })),
  setConfig: jest.fn(),
  validateApiKey: jest.fn((key: string) => key && key.length >= 10),
  maskApiKey: jest.fn((key: string) => {
    if (key.length <= 8) return '****';
    return key.substring(0, 4) + '*'.repeat(key.length - 8) + key.substring(key.length - 4);
  }),
  resolveContext: jest.fn(),
}));

import { Command } from 'commander';
import { ticketCommand } from './ticket';
import {
  ticketsControllerCreate,
  ticketsControllerFindAll,
  ticketsControllerFindByRef,
  ticketsControllerUpdate,
  ticketsControllerSoftDelete,
  ticketsControllerAssign,
  ticketsControllerVerify,
  ticketsControllerStart,
  ticketsControllerStop,
  ticketsControllerFix,
  ticketsControllerVerifyFix,
  ticketsControllerClose,
  ticketsControllerReject,
  labelsControllerAssignLabelFromHttp,
  labelsControllerRemoveLabelFromHttp,
  agentsControllerFindBySlug,
} from '../generated';
import { resolveContext } from '../config';

describe('ticketCommand', () => {
  let program: Command;
  let consoleLogSpy: jest.SpyInstance;
  let consoleErrorSpy: jest.SpyInstance;
  let processExitSpy: jest.SpyInstance;

  beforeEach(() => {
    program = new Command();
    ticketCommand(program);

    // Setup default config
    mockData.apiKey = 'sk-test-key123';
    mockData.apiUrl = 'http://localhost:3100/api';

    // Clear environment variables
    delete process.env.KODA_API_KEY;
    delete process.env.KODA_API_URL;

    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
    processExitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      // Don't throw, just record the call
    }) as any);

    jest.clearAllMocks();
    (resolveContext as jest.Mock).mockImplementation(async (flags: { projectSlug?: string }) => ({
      projectSlug: flags.projectSlug ?? 'koda',
      apiKey: mockData.apiKey || '',
      apiUrl: mockData.apiUrl || '',
    }));
    (ticketsControllerCreate as jest.Mock).mockReset();
    (ticketsControllerFindAll as jest.Mock).mockReset();
    (ticketsControllerFindByRef as jest.Mock).mockReset();
    (ticketsControllerUpdate as jest.Mock).mockReset();
    (ticketsControllerSoftDelete as jest.Mock).mockReset();
    (ticketsControllerAssign as jest.Mock).mockReset();
    (ticketsControllerVerify as jest.Mock).mockReset();
    (ticketsControllerStart as jest.Mock).mockReset();
    (ticketsControllerFix as jest.Mock).mockReset();
    (ticketsControllerVerifyFix as jest.Mock).mockReset();
    (ticketsControllerClose as jest.Mock).mockReset();
    (ticketsControllerReject as jest.Mock).mockReset();
    (labelsControllerAssignLabelFromHttp as jest.Mock).mockReset();
    (labelsControllerRemoveLabelFromHttp as jest.Mock).mockReset();
    (agentsControllerFindBySlug as jest.Mock).mockReset().mockResolvedValue({
      ret: 0,
      data: { id: 'agent-123', slug: 'agent-123' },
    });
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    processExitSpy.mockRestore();
    jest.restoreAllMocks();
  });

  describe('ticket command registration', () => {
    it('registers ticket command', () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      expect(ticketCmd).toBeDefined();
    });

    it('has correct description', () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      expect(ticketCmd?.description()).toBe('Manage tickets');
    });

    it('registers all subcommands', () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      expect(ticketCmd).toBeDefined();

      const subcommands = ticketCmd?.commands.map((cmd) => cmd.name()) || [];
      const expectedSubcommands = [
        'create',
        'list',
        'mine',
        'show',
        'verify',
        'assign',
        'start',
        'fix',
        'verify-fix',
        'close',
        'reject',
        'update',
        'delete',
      ];

      expectedSubcommands.forEach((cmd) => {
        expect(subcommands).toContain(cmd);
      });
    });
  });

  describe('ticket create', () => {
    it('uses project defaults for title-only creation through the real resolver', async () => {
      const { resolveContext: realResolveContext } = jest.requireActual('../config') as typeof import('../config');
      (resolveContext as jest.Mock).mockImplementation((flags: { projectSlug?: string }) =>
        realResolveContext(flags, {
          findProjectConfig: jest.fn(async () => ({
            projectSlug: 'my-project', defaults: { type: 'TASK', priority: 'HIGH' },
          })),
          getConfig: jest.fn(() => ({ apiKey: 'stored-key-12345', apiUrl: 'http://localhost:3100', profiles: {} })),
        }),
      );
      (ticketsControllerCreate as jest.Mock).mockResolvedValue({ ret: 0, data: { ref: 'KODA-1' } });
      const createCmd = program.commands.find((cmd) => cmd.name() === 'ticket')?.commands.find((cmd) => cmd.name() === 'create');

      await createCmd?.parseAsync(['node', 'test', '--title', 'Defaulted ticket']);

      expect(ticketsControllerCreate).toHaveBeenCalledTimes(1);
      expect(ticketsControllerCreate).toHaveBeenCalledWith(expect.objectContaining({
        path: { slug: 'my-project' },
        body: expect.objectContaining({ title: 'Defaulted ticket', type: 'TASK', priority: 'HIGH' }),
      }));
    });

    it.each([
      ['type flag overrides its default independently', ['--type', 'BUG'], { type: 'BUG', priority: 'HIGH' }],
      ['priority flag overrides its default independently', ['--priority', 'LOW'], { type: 'TASK', priority: 'LOW' }],
    ])('%s', async (_name, flags, expected) => {
      (resolveContext as jest.Mock).mockResolvedValue({
        projectSlug: 'my-project', apiKey: 'stored-key-12345', apiUrl: 'http://localhost:3100',
        defaults: { type: 'TASK', priority: 'HIGH' },
      });
      (ticketsControllerCreate as jest.Mock).mockResolvedValue({ ret: 0, data: { ref: 'KODA-2' } });
      const createCmd = program.commands.find((cmd) => cmd.name() === 'ticket')?.commands.find((cmd) => cmd.name() === 'create');
      await createCmd?.parseAsync(['node', 'test', '--title', 'Override ticket', ...flags]);
      expect(ticketsControllerCreate).toHaveBeenCalledWith(expect.objectContaining({
        body: expect.objectContaining(expected),
      }));
    });

    it('older project config omits priority when no priority flag is provided', async () => {
      (resolveContext as jest.Mock).mockResolvedValue({ projectSlug: 'my-project', apiKey: 'stored-key-12345', apiUrl: 'http://localhost:3100', defaults: undefined });
      (ticketsControllerCreate as jest.Mock).mockResolvedValue({ ret: 0, data: { ref: 'KODA-3' } });
      const createCmd = program.commands.find((cmd) => cmd.name() === 'ticket')?.commands.find((cmd) => cmd.name() === 'create');
      await createCmd?.parseAsync(['node', 'test', '--title', 'Legacy config', '--type', 'BUG']);
      const request = (ticketsControllerCreate as jest.Mock).mock.calls[0][0];
      expect(JSON.stringify(request.body)).not.toContain('priority');
    });

    it.each([
      ['missing type', ['--title', 'No type'], undefined],
      ['missing title', ['--type', 'BUG'], undefined],
      ['unsupported default type', ['--title', 'Bad type'], { type: 'ALIEN', priority: 'HIGH' }],
      ['unsupported default priority', ['--title', 'Bad priority'], { type: 'TASK', priority: 'URGENT' }],
      ['empty-string default priority', ['--title', 'Empty priority'], { type: 'TASK', priority: '' }],
      ['false default priority', ['--title', 'False priority'], { type: 'TASK', priority: false as unknown as string }],
      ['empty explicit priority does not fall back', ['--title', 'Empty explicit', '--type', 'TASK', '--priority', ''], { type: 'TASK', priority: 'HIGH' }],
      ['invalid default type overridden by flag', ['--title', 'Override', '--type', 'BUG'], { type: 'ALIEN', priority: 'HIGH' }, true],
      ['invalid default priority overridden by flag', ['--title', 'Override', '--priority', 'LOW'], { type: 'TASK', priority: 'URGENT' }, true],
      ['invalid explicit type does not fall back', ['--title', 'Invalid explicit', '--type', 'ALIEN'], { type: 'TASK', priority: 'HIGH' }],
      ['invalid explicit priority does not fall back', ['--title', 'Invalid explicit', '--type', 'TASK', '--priority', 'URGENT'], { type: 'TASK', priority: 'HIGH' }],
    ])('validates effective inputs: %s', async (_name, flags, defaults, succeeds = false) => {
      (resolveContext as jest.Mock).mockResolvedValue({
        projectSlug: 'my-project', apiKey: 'stored-key-12345', apiUrl: 'http://localhost:3100', defaults,
      });
      (ticketsControllerCreate as jest.Mock).mockResolvedValue({ ret: 0, data: { ref: 'KODA-4' } });
      const createCmd = program.commands.find((cmd) => cmd.name() === 'ticket')?.commands.find((cmd) => cmd.name() === 'create');
      await createCmd?.parseAsync(['node', 'test', ...flags]);
      if (succeeds) {
        expect(ticketsControllerCreate).toHaveBeenCalledTimes(1);
        expect(ticketsControllerCreate).toHaveBeenCalledWith(expect.objectContaining({
          body: expect.objectContaining({
            ...(flags.includes('BUG') ? { type: 'BUG' } : {}),
            ...(flags.includes('LOW') ? { priority: 'LOW' } : {}),
          }),
        }));
      } else {
        expect(processExitSpy).toHaveBeenCalledWith(3);
        expect(ticketsControllerCreate).not.toHaveBeenCalled();
      }
    });

    it('names an empty supplied priority in the exit 3 validation message', async () => {
      (resolveContext as jest.Mock).mockResolvedValue({
        projectSlug: 'my-project', apiKey: 'stored-key-12345', apiUrl: 'http://localhost:3100',
        defaults: { type: 'TASK', priority: '' },
      });
      (ticketsControllerCreate as jest.Mock).mockResolvedValue({ ret: 0, data: { ref: 'KODA-5' } });
      const createCmd = program.commands.find((cmd) => cmd.name() === 'ticket')?.commands.find((cmd) => cmd.name() === 'create');

      await createCmd?.parseAsync(['node', 'test', '--title', 'Blank priority']);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid priority "". Valid values: LOW, MEDIUM, HIGH, CRITICAL'),
      );
      expect(processExitSpy).toHaveBeenCalledWith(3);
      expect(ticketsControllerCreate).not.toHaveBeenCalled();
    });

    it('creates ticket with required options', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        projectId: 'proj-1',
        type: 'BUG',
        title: 'Test bug',
        status: 'CREATED',
        priority: 'MEDIUM',
        createdAt: new Date().toISOString(),
      };

      (ticketsControllerCreate as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      await createCmd?.parseAsync([
        'node',
        'test',
        '--project',
        'test-project',
        '--type',
        'BUG',
        '--title',
        'Test bug',
      ]);

      expect(ticketsControllerCreate).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            type: 'BUG',
            title: 'Test bug',
          }), path: expect.objectContaining({ slug: 'test-project' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('creates ticket with optional description', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        projectId: 'proj-1',
        type: 'ENHANCEMENT',
        title: 'New feature',
        description: 'Feature description',
        status: 'CREATED',
        priority: 'HIGH',
        createdAt: new Date().toISOString(),
      };

      (ticketsControllerCreate as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      await createCmd?.parseAsync([
        'node',
        'test',
        '--project',
        'test-project',
        '--type',
        'ENHANCEMENT',
        '--title',
        'New feature',
        '--desc',
        'Feature description',
      ]);

      expect(ticketsControllerCreate).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            type: 'ENHANCEMENT',
            title: 'New feature',
            description: 'Feature description',
          })})
      );
    });

    it('creates ticket with priority option', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        projectId: 'proj-1',
        type: 'BUG',
        title: 'Critical bug',
        status: 'CREATED',
        priority: 'CRITICAL',
        createdAt: new Date().toISOString(),
      };

      (ticketsControllerCreate as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      await createCmd?.parseAsync([
        'node',
        'test',
        '--project',
        'test-project',
        '--type',
        'BUG',
        '--title',
        'Critical bug',
        '--priority',
        'CRITICAL',
      ]);

      expect(ticketsControllerCreate).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            priority: 'CRITICAL',
          })})
      );
    });

    it('returns JSON with --json flag', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        projectId: 'proj-1',
        type: 'BUG',
        title: 'Test bug',
        status: 'CREATED',
        priority: 'MEDIUM',
        createdAt: new Date().toISOString(),
      };

      (ticketsControllerCreate as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      try {
        await createCmd?.parseAsync([
          'node',
          'test',
          '--project',
          'test-project',
          '--type',
          'BUG',
          '--title',
          'Test bug',
          '--json',
        ]);
      } catch {
        // Expected
      }

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('ticket-1'));
    });

    it('exits with code 3 when required options are missing', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      try {
        await createCmd?.parseAsync([
          'node',
          'test',
          '--project',
          'test-project',
          '--type',
          'BUG',
          // Missing --title
        ]);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
    });

    it('exits with code 2 when API key is not configured', async () => {
      mockData.apiKey = '';
      mockData.apiUrl = '';

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      try {
        await createCmd?.parseAsync([
          'node',
          'test',
          '--project',
          'test-project',
          '--type',
          'BUG',
          '--title',
          'Test bug',
        ]);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(2);
    });

    it('handles API errors gracefully', async () => {
      const mockError = new Error('API Error');
      (mockError as any).response = { status: 500 };

      (ticketsControllerCreate as jest.Mock).mockRejectedValue(mockError);

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      try {
        await createCmd?.parseAsync([
          'node',
          'test',
          '--project',
          'test-project',
          '--type',
          'BUG',
          '--title',
          'Test bug',
        ]);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('accepts uppercase --type BUG and calls API', async () => {
      const mockTicket = { id: 'ticket-1', number: 1, type: 'BUG', title: 'Test', status: 'CREATED' };
      (ticketsControllerCreate as jest.Mock).mockResolvedValue({ ret: 0, data: mockTicket });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      await createCmd?.parseAsync(['node', 'test', '--project', 'proj', '--type', 'BUG', '--title', 'Test']);

      expect(ticketsControllerCreate).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ type: 'BUG' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('exits with code 3 and error message when --type is lowercase bug', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      await createCmd?.parseAsync(['node', 'test', '--project', 'proj', '--type', 'bug', '--title', 'Test']);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid type bug. Valid values: BUG, ENHANCEMENT, TASK, QUESTION')
      );
      expect(processExitSpy).toHaveBeenCalledWith(3);
    });

    it('accepts uppercase --priority HIGH and calls API', async () => {
      const mockTicket = { id: 'ticket-1', number: 1, type: 'BUG', title: 'Test', status: 'CREATED', priority: 'HIGH' };
      (ticketsControllerCreate as jest.Mock).mockResolvedValue({ ret: 0, data: mockTicket });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      await createCmd?.parseAsync(['node', 'test', '--project', 'proj', '--type', 'BUG', '--title', 'Test', '--priority', 'HIGH']);

      expect(ticketsControllerCreate).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ priority: 'HIGH' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('exits with code 3 and error message when --priority is lowercase high', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const createCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'create');

      await createCmd?.parseAsync(['node', 'test', '--project', 'proj', '--type', 'BUG', '--title', 'Test', '--priority', 'high']);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid priority high. Valid values: LOW, MEDIUM, HIGH, CRITICAL')
      );
      expect(processExitSpy).toHaveBeenCalledWith(3);
    });
  });

  describe('ticket list', () => {
    it('describes --assigned-to as a user ID or self in generated help', () => {
      const listCmd = program.commands.find((cmd) => cmd.name() === 'ticket')?.commands.find((cmd) => cmd.name() === 'list');

      expect(listCmd?.helpInformation()).toContain('--assigned-to <user-id>');
      expect(listCmd?.helpInformation()).toContain('user ID or self');
      expect(listCmd?.helpInformation()).not.toContain('--assigned-to <slug>');
    });

    it('preserves self shorthand in the assigned-to request mapping', async () => {
      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: [], total: 0, current: 1, size: 20, hasNext: false, hasPrev: false },
      });
      const listCmd = program.commands.find((cmd) => cmd.name() === 'ticket')?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync(['node', 'test', '--project', 'koda', '--assigned-to', 'self']);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(expect.objectContaining({
        query: expect.objectContaining({ assignedTo: 'self' }),
      }));
    });

    it('lists tickets for a project', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          type: 'BUG',
          title: 'Bug 1',
          status: 'verified',
          priority: 'HIGH',
          assignee: { slug: 'agent-1', name: 'Agent 1' },
        },
        {
          id: 'ticket-2',
          number: 2,
          type: 'ENHANCEMENT',
          title: 'Feature 1',
          status: 'CREATED',
          priority: 'MEDIUM',
          assignee: null,
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 2, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync(['node', 'test', '--project', 'test-project']);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ path: expect.objectContaining({ slug: 'test-project' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('filters tickets by status', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          type: 'BUG',
          title: 'Verified bug',
          status: 'verified',
          priority: 'HIGH',
          assignee: null,
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync([
        'node',
        'test',
        '--project',
        'test-project',
        '--status',
        'verified',
      ]);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ status: 'verified' })})
      );
    });

    it('filters tickets by type', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          type: 'BUG',
          title: 'Bug 1',
          status: 'CREATED',
          priority: 'HIGH',
          assignee: null,
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync([
        'node',
        'test',
        '--project',
        'test-project',
        '--type',
        'BUG',
      ]);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ type: 'BUG' })})
      );
    });

    it('filters tickets by priority', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          type: 'BUG',
          title: 'Critical bug',
          status: 'CREATED',
          priority: 'CRITICAL',
          assignee: null,
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync([
        'node',
        'test',
        '--project',
        'test-project',
        '--priority',
        'CRITICAL',
      ]);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ priority: 'CRITICAL' })})
      );
    });

    it('passes an ordinary assignee user ID unchanged to the SDK', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          type: 'BUG',
          title: 'Assigned bug',
          status: 'in_progress',
          priority: 'HIGH',
          assignee: { slug: 'agent-1', name: 'Agent 1' },
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync([
        'node',
        'test',
        '--project',
        'test-project',
        '--assigned-to',
        'user-123',
      ]);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ assignedTo: 'user-123' })})
      );
    });

    it('filters unassigned tickets', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          type: 'BUG',
          title: 'Unassigned bug',
          status: 'verified',
          priority: 'HIGH',
          assignee: null,
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync([
        'node',
        'test',
        '--project',
        'test-project',
        '--unassigned',
      ]);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ unassigned: true })})
      );
    });

    it('sends --page and --size as current and size', async () => {
      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: [], total: 0, current: 2, size: 10, hasNext: false, hasPrev: true },
      });
      const listCmd = program.commands.find((c) => c.name() === 'ticket')?.commands.find((c) => c.name() === 'list');

      await listCmd?.parseAsync(['node', 'test', '--project', 'test-project', '--page', '2', '--size', '10']);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ current: 2, size: 10 }) }),
      );
    });

    it('prints a next-page hint when hasNext', async () => {
      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: [], total: 45, current: 1, size: 20, hasNext: true, hasPrev: false },
      });
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      const listCmd = program.commands.find((c) => c.name() === 'ticket')?.commands.find((c) => c.name() === 'list');

      await listCmd?.parseAsync(['node', 'test', '--project', 'test-project']);

      expect(logSpy.mock.calls.flat().join('\n')).toContain('--page 2');
      logSpy.mockRestore();
    });

    it('displays table with correct columns', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          type: 'BUG',
          title: 'Test bug',
          status: 'verified',
          priority: 'HIGH',
          assignee: { slug: 'agent-1', name: 'Agent 1' },
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync(['node', 'test', '--project', 'test-project']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('#'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Type'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Priority'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Status'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Assignee'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Title'));
    });

    it('returns JSON with --json flag', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          type: 'BUG',
          title: 'Test bug',
          status: 'verified',
          priority: 'HIGH',
          assignee: null,
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      try {
        await listCmd?.parseAsync(['node', 'test', '--project', 'test-project', '--json']);
      } catch {
        // Expected
      }

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('ticket-1'));
    });

    it('renders ticket with ref field as first column when ref is present', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          ref: 'NAX-1',
          type: 'BUG',
          title: 'Test bug',
          status: 'verified',
          priority: 'HIGH',
          assignee: { slug: 'agent-1', name: 'Agent 1' },
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync(['node', 'test', '--project', 'test-project']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('NAX-1'));
    });

    it('renders ticket with fallback KODA- prefix as first column when ref is undefined', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          ref: undefined,
          type: 'BUG',
          title: 'Test bug',
          status: 'verified',
          priority: 'HIGH',
          assignee: { slug: 'agent-1', name: 'Agent 1' },
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      await listCmd?.parseAsync(['node', 'test', '--project', 'test-project']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('KODA-1'));
    });
  });

  describe('ticket mine', () => {
    it('includes later assignments in one JSON array and preserves filters', async () => {
      const rows = Array.from({ length: 21 }, (_, id) => ({ id }));
      (ticketsControllerFindAll as jest.Mock)
        .mockResolvedValueOnce({ ret: 0, data: { records: rows.slice(0, 20), hasNext: true } })
        .mockResolvedValueOnce({ ret: 0, data: { records: rows.slice(20), hasNext: false } });
      const ticket = program.commands.find(cmd => cmd.name() === 'ticket');
      await ticket?.commands.find(cmd => cmd.name() === 'mine')?.parseAsync(['node', 'test', '--status', 'CREATED', '--json']);
      expect(ticketsControllerFindAll).toHaveBeenLastCalledWith(expect.objectContaining({
        query: { status: 'CREATED', assignedTo: 'self', current: 2 },
      }));
      expect(consoleLogSpy).toHaveBeenCalledWith(JSON.stringify(rows, null, 2));
    });

    it('lists tickets assigned to current agent', async () => {
      const mockTickets = [
        {
          id: 'ticket-1',
          number: 1,
          type: 'BUG',
          title: 'My bug',
          status: 'in_progress',
          priority: 'HIGH',
          assignee: { slug: 'me', name: 'Me' },
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const mineCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'mine');

      await mineCmd?.parseAsync(['node', 'test']);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ assignedTo: 'self' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('supports optional project filter', async () => {
      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: [], total: 0, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const mineCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'mine');

      await mineCmd?.parseAsync([
        'node',
        'test',
        '--project',
        'test-project',
      ]);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ path: expect.objectContaining({ slug: 'test-project' }), query: expect.objectContaining({ assignedTo: 'self' })})
      );
    });

    it('supports status filter', async () => {
      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: [], total: 0, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const mineCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'mine');

      await mineCmd?.parseAsync([
        'node',
        'test',
        '--status',
        'verified',
      ]);

      expect(ticketsControllerFindAll).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ status: 'verified' })})
      );
    });

    it('returns JSON with --json flag', async () => {
      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: [], total: 0, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const mineCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'mine');

      try {
        await mineCmd?.parseAsync(['node', 'test', '--json']);
      } catch {
        // Expected
      }

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('['));
    });

    it('renders ticket with ref field as first column when ref is present', async () => {
      const mockTickets = [
        {
          id: 'ticket-2',
          number: 2,
          ref: 'NAX-2',
          type: 'ENHANCEMENT',
          title: 'Test feature',
          status: 'in_progress',
          priority: 'MEDIUM',
          assignee: { slug: 'me', name: 'Me' },
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const mineCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'mine');

      await mineCmd?.parseAsync(['node', 'test']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('NAX-2'));
    });

    it('renders ticket with fallback KODA- prefix as first column when ref is undefined', async () => {
      const mockTickets = [
        {
          id: 'ticket-2',
          number: 2,
          ref: undefined,
          type: 'ENHANCEMENT',
          title: 'Test feature',
          status: 'in_progress',
          priority: 'MEDIUM',
          assignee: { slug: 'me', name: 'Me' },
        },
      ];

      (ticketsControllerFindAll as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { records: mockTickets, total: 1, current: 1, size: 20, hasNext: false, hasPrev: false },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const mineCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'mine');

      await mineCmd?.parseAsync(['node', 'test']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('KODA-2'));
    });
  });

  describe('ticket show', () => {
    it('displays ticket details by KODA-* reference', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 42,
        projectKey: 'KODA',
        type: 'BUG',
        title: 'Test bug',
        description: 'A description',
        status: 'verified',
        priority: 'HIGH',
        assignee: { slug: 'agent-1', name: 'Agent 1' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        comments: [
          {
            id: 'comment-1',
            body: 'A comment',
            type: 'general',
            createdAt: new Date().toISOString(),
            author: { name: 'Author' },
          },
        ],
      };

      (ticketsControllerFindByRef as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const showCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'show');

      await showCmd?.parseAsync(['node', 'test', 'KODA-42']);

      expect(ticketsControllerFindByRef).toHaveBeenCalledWith(
        expect.objectContaining({ path: expect.objectContaining({ slug: 'koda', ref: 'KODA-42' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('displays ticket details by CUID', async () => {
      const mockTicket = {
        id: 'cuid123456',
        number: 1,
        projectKey: 'TEST',
        type: 'ENHANCEMENT',
        title: 'New feature',
        status: 'CREATED',
        priority: 'MEDIUM',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      (ticketsControllerFindByRef as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const showCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'show');

      await showCmd?.parseAsync(['node', 'test', 'cuid123456']);

      expect(ticketsControllerFindByRef).toHaveBeenCalledWith(
        expect.objectContaining({ path: expect.objectContaining({ slug: 'koda', ref: 'cuid123456' })})
      );
    });

    it('displays all ticket details including timestamps', async () => {
      const now = new Date().toISOString();
      const mockTicket = {
        id: 'ticket-1',
        number: 42,
        projectKey: 'KODA',
        type: 'BUG',
        title: 'Test bug',
        description: 'A description',
        status: 'verified',
        priority: 'HIGH',
        assignee: { slug: 'agent-1', name: 'Agent 1' },
        createdAt: now,
        updatedAt: now,
        comments: [],
      };

      (ticketsControllerFindByRef as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const showCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'show');

      await showCmd?.parseAsync(['node', 'test', 'KODA-42']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Title'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Status'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Created'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Updated'));
    });

    it('displays all comments with details', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 42,
        projectKey: 'KODA',
        type: 'BUG',
        title: 'Test bug',
        status: 'verified',
        priority: 'HIGH',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        comments: [
          {
            id: 'comment-1',
            body: 'Verification comment',
            type: 'verification',
            createdAt: new Date().toISOString(),
            author: { name: 'Reviewer' },
          },
          {
            id: 'comment-2',
            body: 'Fix report',
            type: 'fix_report',
            createdAt: new Date().toISOString(),
            author: { name: 'Developer' },
          },
        ],
      };

      (ticketsControllerFindByRef as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const showCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'show');

      await showCmd?.parseAsync(['node', 'test', 'KODA-42']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Verification comment'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Fix report'));
    });

    it('returns JSON with --json flag', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 42,
        projectKey: 'KODA',
        type: 'BUG',
        title: 'Test bug',
        status: 'verified',
        priority: 'HIGH',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      (ticketsControllerFindByRef as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const showCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'show');

      try {
        await showCmd?.parseAsync(['node', 'test', 'KODA-42', '--json']);
      } catch {
        // Expected
      }

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('ticket-1'));
    });

    it('handles not found error', async () => {
      const mockError = new Error('Not found');
      (mockError as any).response = { status: 404 };

      (ticketsControllerFindByRef as jest.Mock).mockRejectedValue(mockError);

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const showCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'show');

      try {
        await showCmd?.parseAsync(['node', 'test', 'KODA-999']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(4);
    });
  });

  describe('ticket verify', () => {
    it('transitions ticket from CREATED to VERIFIED with comment', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'verified',
        priority: 'HIGH',
        createdAt: new Date().toISOString(),
      };

      (ticketsControllerVerify as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify');

      await verifyCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--comment',
        'Verified this bug',
      ]);

      expect(ticketsControllerVerify).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            body: 'Verified this bug',
          }), path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('requires comment option', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify');

      try {
        await verifyCmd?.parseAsync(['node', 'test', 'KODA-1']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
    });

    it('calls API with body comment', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'verified',
        priority: 'HIGH',
      };

      (ticketsControllerVerify as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify');

      await verifyCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--comment',
        'Verified',
      ]);

      expect(ticketsControllerVerify).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            body: 'Verified',
          })})
      );
    });

    it('displays transition error message on API validation failure', async () => {
      const mockError = new Error('Invalid transition');
      (mockError as any).response = {
        status: 400,
        data: { error: 'Cannot transition from IN_PROGRESS to VERIFIED' },
      };

      (ticketsControllerVerify as jest.Mock).mockRejectedValue(mockError);

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify');

      try {
        await verifyCmd?.parseAsync([
          'node',
          'test',
          'KODA-1',
          '--comment',
          'Verified',
        ]);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
    });
  });

  describe('ticket assign', () => {
    it('assigns ticket to specific agent', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'verified',
        priority: 'HIGH',
        assignee: { slug: 'agent-123', name: 'Agent Name' },
      };

      (ticketsControllerAssign as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const assignCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'assign');

      await assignCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--to',
        'agent-123',
      ]);

      expect(agentsControllerFindBySlug).toHaveBeenCalledWith({ path: { slug: 'agent-123' }});
      expect(ticketsControllerAssign).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ agentId: 'agent-123' }), path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('unassigns ticket when --to is omitted', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'verified',
        priority: 'HIGH',
        assignee: null,
      };

      (ticketsControllerAssign as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const assignCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'assign');

      await assignCmd?.parseAsync(['node', 'test', 'KODA-1']);

      expect(agentsControllerFindBySlug).not.toHaveBeenCalled();
      expect(ticketsControllerAssign).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({}), path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
    });
  });

  describe('ticket stop', () => {
    it('sends the comment only when one is given', async () => {
      (ticketsControllerStop as jest.Mock).mockResolvedValue({ ret: 0, data: {} });
      const stopCmd = program.commands.find((cmd) => cmd.name() === 'ticket')?.commands.find((cmd) => cmd.name() === 'stop');
      await stopCmd?.parseAsync(['node', 'test', 'KODA-1']);
      expect(ticketsControllerStop).toHaveBeenLastCalledWith({ path: { slug: 'koda', ref: 'KODA-1' }, body: {} });
      await stopCmd?.parseAsync(['node', 'test', 'KODA-1', '--comment', 'other plan']);
      expect(ticketsControllerStop).toHaveBeenLastCalledWith({ path: { slug: 'koda', ref: 'KODA-1' }, body: { body: 'other plan' } });
    });
  });

  describe('ticket start', () => {
    it('transitions ticket from VERIFIED to IN_PROGRESS', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'in_progress',
        priority: 'HIGH',
      };

      (ticketsControllerStart as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const startCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'start');

      await startCmd?.parseAsync(['node', 'test', 'KODA-1']);

      expect(ticketsControllerStart).toHaveBeenCalledWith(
        expect.objectContaining({ path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('displays error on invalid transition', async () => {
      const mockError = new Error('Invalid transition');
      (mockError as any).response = {
        status: 400,
        data: { error: 'Cannot transition from CREATED to IN_PROGRESS' },
      };

      (ticketsControllerStart as jest.Mock).mockRejectedValue(mockError);

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const startCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'start');

      try {
        await startCmd?.parseAsync(['node', 'test', 'KODA-1']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
    });
  });

  describe('ticket fix', () => {
    it('transitions ticket from IN_PROGRESS to VERIFY_FIX with comment', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'verify_fix',
        priority: 'HIGH',
      };

      (ticketsControllerFix as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const fixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'fix');

      await fixCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--comment',
        'Fixed the bug',
      ]);

      expect(ticketsControllerFix).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            body: 'Fixed the bug',
          }), path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('calls API with fix comment', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'verify_fix',
        priority: 'HIGH',
      };

      (ticketsControllerFix as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const fixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'fix');

      await fixCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--comment',
        'Fixed the bug',
        '--git-ref',
        'v1.0:src/auth.ts:42',
      ]);

      expect(ticketsControllerFix).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            body: 'Fixed the bug',
          })})
      );
    });

    it('requires comment option', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const fixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'fix');

      try {
        await fixCmd?.parseAsync(['node', 'test', 'KODA-1']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
    });

    it('calls API with body comment', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'verify_fix',
        priority: 'HIGH',
      };

      (ticketsControllerFix as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const fixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'fix');

      await fixCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--comment',
        'Fixed',
      ]);

      expect(ticketsControllerFix).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            body: 'Fixed',
          })})
      );
    });
  });

  describe('ticket verify-fix', () => {
    it('--pass sends approve=true in one call and never calls close', async () => {
      (ticketsControllerVerifyFix as jest.Mock).mockResolvedValue({ data: {} });
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyFixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify-fix');
      await verifyFixCmd?.parseAsync(['node', 'test', 'KODA-1', '--comment', 'Looks good', '--pass']);
      expect(ticketsControllerVerifyFix).toHaveBeenCalledWith(expect.objectContaining({
        body: { body: 'Looks good' }, path: { slug: 'koda', ref: 'KODA-1' }, query: { approve: true },
      }));
      expect(ticketsControllerClose).not.toHaveBeenCalled();
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('--fail sends approve=false', async () => {
      (ticketsControllerVerifyFix as jest.Mock).mockResolvedValue({ data: {} });
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyFixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify-fix');
      await verifyFixCmd?.parseAsync(['node', 'test', 'KODA-1', '--comment', 'Broken', '--fail']);
      expect(ticketsControllerVerifyFix).toHaveBeenCalledWith(expect.objectContaining({ query: { approve: false } }));
    });

    it('transitions VERIFY_FIX to IN_PROGRESS with --fail', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'in_progress',
        priority: 'HIGH',
      };

      (ticketsControllerVerifyFix as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyFixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify-fix');

      await verifyFixCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--comment',
        'Need more work',
        '--fail',
      ]);

      expect(ticketsControllerVerifyFix).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            body: 'Need more work',
          })})
      );
    });

    it('requires comment option', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyFixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify-fix');

      try {
        await verifyFixCmd?.parseAsync(['node', 'test', 'KODA-1']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
    });

    it('calls API with review comment', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'closed',
        priority: 'HIGH',
      };

      (ticketsControllerVerifyFix as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyFixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify-fix');

      await verifyFixCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--comment',
        'Looks good',
        '--pass',
      ]);

      expect(ticketsControllerVerifyFix).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            body: 'Looks good',
          })})
      );
    });
  });

  describe('ticket close', () => {
    it('sends the reason as the comment body', async () => {
      (ticketsControllerClose as jest.Mock).mockResolvedValue({ data: {} });
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const closeCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'close');
      await closeCmd?.parseAsync(['node', 'test', 'KODA-1', '--reason', 'duplicate of KODA-2']);
      expect(ticketsControllerClose).toHaveBeenCalledWith({
        body: { body: 'duplicate of KODA-2' }, path: { slug: 'koda', ref: 'KODA-1' },
      });
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it.each([[[]], [['--reason', '   ']]])('exits 3 without calling the API when the reason is missing or blank (%j)', async (extra) => {
      // handleApiError only records process.exit in beforeEach; make it throw so
      // execution stops before the API call (mirrors the real exit semantics).
      processExitSpy.mockImplementation(() => {
        throw new Error('process.exit called');
      });
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const closeCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'close');
      try {
        await closeCmd?.parseAsync(['node', 'test', 'KODA-1', ...extra]);
      } catch {
        // Expected: the mocked process.exit throws to stop execution
      }
      expect(ticketsControllerClose).not.toHaveBeenCalled();
      expect(processExitSpy).toHaveBeenCalledWith(3);
    });

    it('displays error on invalid transition', async () => {
      const mockError = new Error('Invalid transition');
      (mockError as any).response = {
        status: 400,
        data: { error: 'Cannot close ticket in CREATED state' },
      };

      (ticketsControllerClose as jest.Mock).mockRejectedValue(mockError);

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const closeCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'close');

      try {
        await closeCmd?.parseAsync(['node', 'test', 'KODA-1', '--reason', 'no longer needed']);
      } catch {
        // Expected
      }

      expect(ticketsControllerClose).toHaveBeenCalledWith({
        body: { body: 'no longer needed' },
        path: { slug: 'koda', ref: 'KODA-1' },
      });
      const errorOutput = consoleErrorSpy.mock.calls.flat().join('\n');
      expect(errorOutput).toContain('Invalid transition');
      expect(processExitSpy).toHaveBeenCalledWith(3);
    });
  });

  describe('ticket reject', () => {
    it('rejects ticket from any state with comment', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'rejected',
        priority: 'HIGH',
      };

      (ticketsControllerReject as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const rejectCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'reject');

      await rejectCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--comment',
        'Not reproducible',
      ]);

      expect(ticketsControllerReject).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            body: 'Not reproducible',
          }), path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('requires comment option', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const rejectCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'reject');

      try {
        await rejectCmd?.parseAsync(['node', 'test', 'KODA-1']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
    });

    it('calls API with rejection comment', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        type: 'BUG',
        title: 'Test bug',
        status: 'rejected',
        priority: 'HIGH',
      };

      (ticketsControllerReject as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const rejectCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'reject');

      await rejectCmd?.parseAsync([
        'node',
        'test',
        'KODA-1',
        '--comment',
        'Rejected',
      ]);

      expect(ticketsControllerReject).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({
            body: 'Rejected',
          })})
      );
    });
  });

  describe('error handling and exit codes', () => {
    it('exits with code 2 when API key is not configured', async () => {
      mockData.apiKey = '';
      mockData.apiUrl = '';

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      try {
        await listCmd?.parseAsync(['node', 'test', '--project', 'test-project']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(2);
    });

    it('exits with code 1 on API error', async () => {
      const mockError = new Error('API Error');
      (mockError as any).response = { status: 500 };

      (ticketsControllerFindAll as jest.Mock).mockRejectedValue(mockError);

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      try {
        await listCmd?.parseAsync(['node', 'test', '--project', 'test-project']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('exits with code 2 on unauthorized error', async () => {
      const mockError = new Error('Unauthorized');
      (mockError as any).response = { status: 401 };

      (ticketsControllerFindAll as jest.Mock).mockRejectedValue(mockError);

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const listCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'list');

      try {
        await listCmd?.parseAsync(['node', 'test', '--project', 'test-project']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(2);
    });
  });


  describe('ticket update', () => {
    it('updates ticket title and exits 0 (AC1)', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        ref: 'KODA-1',
        type: 'BUG',
        title: 'New title',
        status: 'CREATED',
        priority: 'MEDIUM',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      (ticketsControllerUpdate as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const updateCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'update');

      await updateCmd?.parseAsync(['node', 'test', 'KODA-1', '--project', 'koda', '--title', 'New title']);

      expect(ticketsControllerUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ title: 'New title' }), path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('sends uppercase priority to API (AC2)', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        ref: 'KODA-1',
        type: 'BUG',
        title: 'Test',
        status: 'CREATED',
        priority: 'HIGH',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      (ticketsControllerUpdate as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const updateCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'update');

      await updateCmd?.parseAsync(['node', 'test', 'KODA-1', '--project', 'koda', '--priority', 'HIGH']);

      expect(ticketsControllerUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ priority: 'HIGH' }), path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
    });

    it('returns JSON with --json flag', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        ref: 'KODA-1',
        type: 'BUG',
        title: 'New title',
        status: 'CREATED',
        createdAt: new Date().toISOString(),
      };

      (ticketsControllerUpdate as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const updateCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'update');

      await updateCmd?.parseAsync(['node', 'test', 'KODA-1', '--project', 'koda', '--title', 'New title', '--json']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('ticket-1'));
    });

    it('exits 2 when API key not configured', async () => {
      mockData.apiKey = '';
      mockData.apiUrl = '';

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const updateCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'update');

      await updateCmd?.parseAsync(['node', 'test', 'KODA-1', '--project', 'koda', '--title', 'x']);

      expect(processExitSpy).toHaveBeenCalledWith(2);
    });
  });

  describe('ticket delete', () => {
    it('soft-deletes ticket with --force and exits 0 (AC3)', async () => {
      (ticketsControllerSoftDelete as jest.Mock).mockResolvedValue({
        ret: 0,
        data: null,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const deleteCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'delete');

      await deleteCmd?.parseAsync(['node', 'test', 'KODA-1', '--project', 'koda', '--force']);

      expect(ticketsControllerSoftDelete).toHaveBeenCalledWith(
        expect.objectContaining({ path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('exits 1 with hint when --force is omitted (AC4)', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const deleteCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'delete');

      await deleteCmd?.parseAsync(['node', 'test', 'KODA-1', '--project', 'koda']);

      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('--force'));
    });

    it('exits 2 when API key not configured', async () => {
      mockData.apiKey = '';
      mockData.apiUrl = '';

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const deleteCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'delete');

      await deleteCmd?.parseAsync(['node', 'test', 'KODA-1', '--project', 'koda', '--force']);

      expect(processExitSpy).toHaveBeenCalledWith(2);
    });
  });

  describe('ticket assign with --agent option', () => {
    it('assigns ticket to agent via --agent slug (AC5)', async () => {
      (ticketsControllerAssign as jest.Mock).mockResolvedValue({
        ret: 0,
        data: { id: 'ticket-1', number: 1, type: 'BUG', title: 'Test', status: 'VERIFIED' },
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const assignCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'assign');

      await assignCmd?.parseAsync(['node', 'test', 'KODA-1', '--project', 'koda', '--agent', 'subrina-coder']);

      expect(agentsControllerFindBySlug).toHaveBeenCalledWith({ path: { slug: 'subrina-coder' }});
      expect(ticketsControllerAssign).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ agentId: 'agent-123' }), path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
      );
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('exits 4 with "not found" when agent slug is not found (AC6)', async () => {
      const mockError = new Error('Not found');
      (mockError as any).response = { status: 404, data: { message: 'Agent not found' } };

      (agentsControllerFindBySlug as jest.Mock).mockRejectedValue(mockError);

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const assignCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'assign');

      await assignCmd?.parseAsync(['node', 'test', 'KODA-1', '--project', 'koda', '--agent', 'nonexistent']);

      expect(processExitSpy).toHaveBeenCalledWith(4);
      expect(ticketsControllerAssign).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('not found'));
    });
  });

  describe('ticket show ref from API response', () => {
    it('displays ticket.ref from API response (AC7)', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 1,
        ref: 'KODA-1',
        type: 'BUG',
        title: 'Test bug',
        status: 'CREATED',
        priority: 'MEDIUM',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        comments: [],
      };

      (ticketsControllerFindByRef as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const showCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'show');

      await showCmd?.parseAsync(['node', 'test', 'KODA-1']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('KODA-1'));
    });

    it('falls back to KODA-<number> when ref field is absent', async () => {
      const mockTicket = {
        id: 'ticket-1',
        number: 42,
        type: 'BUG',
        title: 'Test bug',
        status: 'CREATED',
        priority: 'MEDIUM',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        comments: [],
      };

      (ticketsControllerFindByRef as jest.Mock).mockResolvedValue({
        ret: 0,
        data: mockTicket,
      });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const showCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'show');

      await showCmd?.parseAsync(['node', 'test', 'KODA-42']);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('KODA-42'));
    });
  });

  describe('US-004: comment required and start help text', () => {
    it('ticket fix exits 3 with "Comment is required" when --comment is omitted', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const fixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'fix');

      try {
        await fixCmd?.parseAsync(['node', 'test', 'KODA-1']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Comment is required')
      );
    });

    it('ticket verify exits 3 with "Comment is required" when --comment is omitted', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const verifyCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'verify');

      try {
        await verifyCmd?.parseAsync(['node', 'test', 'KODA-1']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Comment is required')
      );
    });

    it('ticket reject exits 3 with "Comment is required" when --comment is omitted', async () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const rejectCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'reject');

      try {
        await rejectCmd?.parseAsync(['node', 'test', 'KODA-1']);
      } catch {
        // Expected
      }

      expect(processExitSpy).toHaveBeenCalledWith(3);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Comment is required')
      );
    });

    it('ticket start description includes "CREATED or VERIFIED → IN_PROGRESS"', () => {
      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const startCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'start');

      expect(startCmd?.description()).toContain('CREATED or VERIFIED');
    });

    it('ticket fix sends { body: comment } to the API', async () => {
      (ticketsControllerFix as jest.Mock).mockResolvedValue({ ret: 0, data: {} });

      const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
      const fixCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'fix');

      await fixCmd?.parseAsync(['node', 'test', 'KODA-1', '--comment', 'Fixed null ref']);

      expect(ticketsControllerFix).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ body: 'Fixed null ref' })})
      );
    });
  });

  describe('ticket label', () => {
    describe('ticket label add', () => {
      it('attaches a label to a ticket and exits 0', async () => {
        (labelsControllerAssignLabelFromHttp as jest.Mock).mockResolvedValue(undefined);

        const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
        const labelCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'label');
        const addCmd = labelCmd?.commands.find((cmd) => cmd.name() === 'add');

        await addCmd?.parseAsync([
          'node', 'test', 'KODA-1', '--project', 'koda', '--label', 'lbl-1',
        ]);

        expect(labelsControllerAssignLabelFromHttp).toHaveBeenCalledWith(
          expect.objectContaining({ body: expect.objectContaining({ labelId: 'lbl-1' }), path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1' })})
        );
        expect(processExitSpy).toHaveBeenCalledWith(0);
      });

      it('exits 2 when API key is not configured', async () => {
        mockData.apiKey = '';
        mockData.apiUrl = '';

        const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
        const labelCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'label');
        const addCmd = labelCmd?.commands.find((cmd) => cmd.name() === 'add');

        await addCmd?.parseAsync([
          'node', 'test', 'KODA-1', '--project', 'koda', '--label', 'lbl-1',
        ]);

        expect(processExitSpy).toHaveBeenCalledWith(2);
      });
    });

    describe('ticket label remove', () => {
      it('detaches a label from a ticket and exits 0', async () => {
        (labelsControllerRemoveLabelFromHttp as jest.Mock).mockResolvedValue(undefined);

        const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
        const labelCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'label');
        const removeCmd = labelCmd?.commands.find((cmd) => cmd.name() === 'remove');

        await removeCmd?.parseAsync([
          'node', 'test', 'KODA-1', '--project', 'koda', '--label', 'lbl-1',
        ]);

        expect(labelsControllerRemoveLabelFromHttp).toHaveBeenCalledWith(
          expect.objectContaining({ path: expect.objectContaining({ slug: 'koda', ref: 'KODA-1', labelId: 'lbl-1' })})
        );
        expect(processExitSpy).toHaveBeenCalledWith(0);
      });

      it('exits 2 when API key is not configured', async () => {
        mockData.apiKey = '';
        mockData.apiUrl = '';

        const ticketCmd = program.commands.find((cmd) => cmd.name() === 'ticket');
        const labelCmd = ticketCmd?.commands.find((cmd) => cmd.name() === 'label');
        const removeCmd = labelCmd?.commands.find((cmd) => cmd.name() === 'remove');

        await removeCmd?.parseAsync([
          'node', 'test', 'KODA-1', '--project', 'koda', '--label', 'lbl-1',
        ]);

        expect(processExitSpy).toHaveBeenCalledWith(2);
      });
    });
  });
});
