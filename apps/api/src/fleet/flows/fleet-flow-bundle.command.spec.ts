import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import { describe, expect, it, vi } from 'vitest';
import { runWithActionContext } from '../../action-context/action-context';
import type { ApprovalRequestRecord } from '../../approvals/domain/approval.domain';
import {
  FleetFlowBundleCommand,
  parseFlowBundleInput,
  THREAD_FLOW_BUNDLE_VARIANT,
  type FlowBundleRouteInput,
} from './fleet-flow-bundle.command';

const SHA_R1 = '1'.repeat(40);
const SHA_R2 = '2'.repeat(40);
const ROLES = { reviewer: 'acp:claude', supervisor: 'native:fast' };

function setup() {
  const bundle = {
    start: vi.fn().mockResolvedValue({ flows: [] }),
    openStopTicketRef: vi.fn(async (_repoId: string, _feature: string): Promise<string | null> => null),
  };
  const repos = {
    findIdentity: vi.fn(async (id: string) => id === 'r1'
      ? { provider: 'github', owner: 'acme', name: 'bundle-one' }
      : id === 'r2' ? { provider: 'github', owner: 'acme', name: 'bundle-two' } : null),
  };
  const threads = {
    get: vi.fn().mockResolvedValue({
      worktrees: [
        { repoId: 'r1', feature: 'bundle-alpha' },
        { repoId: 'r2', feature: 'bundle-beta' },
      ],
    }),
  };
  const command = new FleetFlowBundleCommand(bundle as never, repos as never, threads as never);
  return { bundle, repos, threads, command };
}

const routeInput = (over: Record<string, unknown> = {}): unknown => ({
  projectId: 'project-1',
  threadId: 'thread-1',
  body: {
    repos: [
      { repoId: 'r1', specSha: SHA_R1, costCapUsd: 10 },
      { repoId: 'r2', specSha: SHA_R2, costCapUsd: 5 },
    ],
    roles: ROLES,
  },
  ...over,
});

const requestFor = (input: unknown): ApprovalRequestRecord =>
  ({ id: 'request-1', projectId: 'project-1', input }) as unknown as ApprovalRequestRecord;

describe('FleetFlowBundleCommand', () => {
  it('is the fleet.flow.start variant the bundle route registers', () => {
    const { command } = setup();
    expect(command.key).toBe('fleet.flow.start');
    expect(command.variant).toBe('rest:fleet-thread-flow.bundle');
    expect(THREAD_FLOW_BUNDLE_VARIANT).toBe('rest:fleet-thread-flow.bundle');
  });

  it('AC-4: details answers the bundle card from the stored pins, four-place total and one entry per pin', async () => {
    const { command, repos, threads } = setup();

    const details = await command.details(requestFor(command.parse(routeInput())));

    expect(threads.get).toHaveBeenCalledWith('project-1', 'thread-1');
    expect(repos.findIdentity).toHaveBeenCalledWith('r1');
    expect(repos.findIdentity).toHaveBeenCalledWith('r2');
    expect(details).toEqual({
      kind: 'flowBundle',
      threadId: 'thread-1',
      totalCostCapUsd: '15.0000',
      repos: [
        { repo: 'acme/bundle-one', feature: 'bundle-alpha', specSha: SHA_R1, costCapUsd: '10', tickets: [] },
        { repo: 'acme/bundle-two', feature: 'bundle-beta', specSha: SHA_R2, costCapUsd: '5', tickets: [] },
      ],
      roles: ROLES,
    });
  });

  it('#849: pins carry their tickets to the card, and a pin without them shows the ticket of the thread', async () => {
    const { command, threads } = setup();
    const input = routeInput() as { body: { repos: Array<Record<string, unknown>> } };
    input.body.repos[0] = { ...input.body.repos[0], tickets: ['key-1'] };
    const thread = await threads.get('project-1', 'thread-1');
    threads.get.mockResolvedValue({ ...thread, ticket: { id: 't', ref: 'KEY-5', title: 'Own', status: 'CREATED' } } as never);
    const details = await command.details(requestFor(command.parse(input)));
    expect(details?.repos).toMatchObject([{ tickets: ['KEY-1'] }, { tickets: ['KEY-5'] }]);
  });

  it('the card names the ticket an earlier flow left, which the flow takes along, unless the list is full', async () => {
    const { command, bundle } = setup();
    bundle.openStopTicketRef.mockImplementation(async (repoId) => (repoId === 'r1' ? 'KEY-7' : null));
    const input = routeInput() as { body: { repos: Array<Record<string, unknown>> } };
    const ticketsOf = async (tickets: string[]) => {
      input.body.repos[0] = { ...input.body.repos[0], tickets };
      const details = await command.details(requestFor(command.parse(input)));
      const [first] = (details?.repos ?? []) as Array<{ tickets: string[] }>;
      return first?.tickets;
    };
    expect(await ticketsOf(['KEY-1'])).toEqual(['KEY-1', 'KEY-7']);
    expect(await ticketsOf(['KEY-7'])).toEqual(['KEY-7']);
    expect(await ticketsOf(Array.from({ length: 20 }, (_, i) => `KEY-${i + 100}`))).toHaveLength(20);
    expect(bundle.openStopTicketRef).toHaveBeenCalledWith('r1', 'bundle-alpha');
  });

  it('#849: refuses tickets that are not refs, naming the pin', () => {
    const { command } = setup();
    const input = routeInput() as { body: { repos: Array<Record<string, unknown>> } };
    input.body.repos[1] = { ...input.body.repos[1], tickets: 'KEY-1' };
    expect(() => command.parse(input)).toThrow(expect.objectContaining({ args: { reason: 'repos.1.tickets' } }));
  });

  it('details answers null when the thread or one of its repositories no longer exists', async () => {
    const missingThread = setup();
    missingThread.threads.get.mockRejectedValue(new NotFoundAppException({}, 'threads.notFound'));
    await expect(missingThread.command.details(requestFor(routeInput()))).resolves.toBeNull();

    const missingRepo = setup();
    missingRepo.repos.findIdentity.mockResolvedValue(null);
    await expect(missingRepo.command.details(requestFor(routeInput()))).resolves.toBeNull();
  });

  it('details rethrows an unexpected thread lookup failure instead of reading it as a missing thread (branch fix B10)', async () => {
    const { command, threads, repos } = setup();
    const failure = new Error('database unavailable');
    threads.get.mockRejectedValue(failure);

    await expect(command.details(requestFor(routeInput()))).rejects.toBe(failure);
    expect(repos.findIdentity).not.toHaveBeenCalled();
  });

  it('parse normalizes the pins and roles and accepts its own JSON round-trip', () => {
    const { command } = setup();

    const parsed = command.parse(routeInput());

    expect(parsed).toEqual({
      projectId: 'project-1',
      threadId: 'thread-1',
      body: {
        repos: [
          { repoId: 'r1', specSha: SHA_R1, costCapUsd: '10' },
          { repoId: 'r2', specSha: SHA_R2, costCapUsd: '5' },
        ],
        roles: ROLES,
        ackNoMock: false,
      },
    });
    const persisted: unknown = JSON.parse(JSON.stringify(parsed));
    expect(command.parse(persisted)).toEqual(parsed);
    // A caller-supplied identity or project never overrides the route's own.
    expect(command.parse(routeInput({ createdBy: { type: 'USER', id: 'someone' } }))).toEqual(parsed);
  });

  it.each([
    ['the same repository twice', { repos: [
      { repoId: 'r1', specSha: SHA_R1, costCapUsd: 10 },
      { repoId: 'r1', specSha: SHA_R2, costCapUsd: 5 },
    ], roles: ROLES }, 'repos.1.repoId'],
    ['eleven repositories', { repos: Array.from({ length: 11 }, (_, index) => ({
      repoId: `r${index}`, specSha: SHA_R1, costCapUsd: 1,
    })), roles: ROLES }, 'repos'],
    ['no repository at all', { repos: [], roles: ROLES }, 'repos'],
    ['a spec sha that is not 40 hex characters', { repos: [
      { repoId: 'r1', specSha: 'ABC', costCapUsd: 10 },
    ], roles: ROLES }, 'repos.0.specSha'],
    ['an uppercase spec sha', { repos: [
      { repoId: 'r1', specSha: 'A'.repeat(40), costCapUsd: 10 },
    ], roles: ROLES }, 'repos.0.specSha'],
    ['a cost cap of zero', { repos: [
      { repoId: 'r1', specSha: SHA_R1, costCapUsd: 0 },
    ], roles: ROLES }, 'repos.0.costCapUsd'],
    ['a cost cap over the flow ceiling', { repos: [
      { repoId: 'r1', specSha: SHA_R1, costCapUsd: 1000.0001 },
    ], roles: ROLES }, 'repos.0.costCapUsd'],
    ['a cost cap with five decimal places', { repos: [
      { repoId: 'r1', specSha: SHA_R1, costCapUsd: 1.23456 },
    ], roles: ROLES }, 'repos.0.costCapUsd'],
    ['a missing repository id', { repos: [
      { specSha: SHA_R1, costCapUsd: 10 },
    ], roles: ROLES }, 'repos.0.repoId'],
  ])('parse refuses %s naming repos', (_name, body, reason) => {
    const { command } = setup();

    const error: unknown = (() => {
      try { command.parse({ projectId: 'project-1', threadId: 'thread-1', body }); return null; }
      catch (thrown: unknown) { return thrown; }
    })();

    expect(error).toBeInstanceOf(ValidationAppException);
    expect((error as ValidationAppException).args).toMatchObject({ reason });
    expect((error as ValidationAppException).prefix).toBe('fleet.flowBundleInput');
    expect(String((error as ValidationAppException).args?.reason)).toContain('repos');
  });

  it('parseFlowBundleInput accepts a decimal-string cost cap like the flow create body does', () => {
    expect(parseFlowBundleInput({
      repos: [{ repoId: 'r1', specSha: SHA_R1, costCapUsd: '10.5' }],
      roles: ROLES,
    })).toEqual({
      repos: [{ repoId: 'r1', specSha: SHA_R1, costCapUsd: '10.5' }],
      roles: ROLES,
      ackNoMock: false,
    });
  });

  it.each([
    ['a missing reviewer role', { supervisor: 'native:fast' }, 'roles.reviewer'],
    ['a missing supervisor role', { reviewer: 'acp:claude' }, 'roles.supervisor'],
    ['a malformed role name', { reviewer: 'not a role', supervisor: 'native:fast' }, 'roles.reviewer'],
  ])('parse refuses %s the way the flow create body does', (_name, roles, reason) => {
    const { command } = setup();
    const error: unknown = (() => {
      try { command.parse({ projectId: 'project-1', threadId: 'thread-1', body: { repos: [
        { repoId: 'r1', specSha: SHA_R1, costCapUsd: 10 },
      ], roles } }); return null; }
      catch (thrown: unknown) { return thrown; }
    })();
    expect(error).toBeInstanceOf(ValidationAppException);
    expect((error as ValidationAppException).args).toMatchObject({ reason });
  });

  it('execute starts the bundle as the direct human who called it, with no request id', async () => {
    const { command, bundle } = setup();
    const input = command.parse(routeInput()) as FlowBundleRouteInput;

    await runWithActionContext({
      actor: { type: 'USER', id: 'owner-1' }, origin: 'rest',
      approval: { requiredMode: 'human', satisfiedBy: 'human', approverType: 'USER', approverId: 'owner-1' },
    }, () => command.execute(input));

    expect(bundle.start).toHaveBeenCalledOnce();
    expect(bundle.start).toHaveBeenCalledWith({
      projectId: 'project-1', threadId: 'thread-1',
      repos: [
        { repoId: 'r1', specSha: SHA_R1, costCapUsd: '10' },
        { repoId: 'r2', specSha: SHA_R2, costCapUsd: '5' },
      ],
      roles: ROLES,
      ackNoMock: false,
    }, { type: 'USER', id: 'owner-1' }, { approverId: 'owner-1', requestId: null });
  });

  it('execute starts the bundle as the approved requester, carrying the approval request id', async () => {
    const { command, bundle } = setup();
    const input = command.parse(routeInput()) as FlowBundleRouteInput;

    await runWithActionContext({
      actor: { type: 'AGENT', id: 'agent-1' }, origin: 'rest',
      approval: { requiredMode: 'human', satisfiedBy: 'human', approverType: 'USER', approverId: 'owner-1', requestId: 'request-1' },
    }, () => command.execute(input));

    expect(bundle.start).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project-1', threadId: 'thread-1' }),
      { type: 'AGENT', id: 'agent-1' }, { approverId: 'owner-1', requestId: 'request-1' });
  });

  it('execute reads the creator from onBehalfOf when the assistant runs the approved request', async () => {
    const { command, bundle } = setup();
    const input = command.parse(routeInput()) as FlowBundleRouteInput;

    await runWithActionContext({
      actor: { type: 'SYSTEM', id: 'assistant' }, origin: 'thread',
      onBehalfOf: { type: 'AGENT', id: 'agent-1' },
      approval: { requiredMode: 'human', satisfiedBy: 'human', approverType: 'USER', approverId: 'owner-1', requestId: 'request-1' },
    }, () => command.execute(input));

    expect(bundle.start).toHaveBeenCalledWith(expect.anything(), { type: 'AGENT', id: 'agent-1' },
      { approverId: 'owner-1', requestId: 'request-1' });
  });

  it('execute refuses to run without an approving principal in the action context', async () => {
    const { command, bundle } = setup();
    const input = command.parse(routeInput()) as FlowBundleRouteInput;

    await expect(runWithActionContext({ actor: { type: 'USER', id: 'owner-1' }, origin: 'rest' }, () => command.execute(input)))
      .rejects.toThrow(/approving principal/i);
    expect(bundle.start).not.toHaveBeenCalled();
  });
});

describe('parseFlowBundleInput ackNoMock', () => {
  const body = (over: Record<string, unknown>) => ({
    repos: [{ repoId: 'r1', specSha: SHA_R1, costCapUsd: 10 }], roles: ROLES, ...over,
  });

  it.each([[{}, false], [{ ackNoMock: false }, false], [{ ackNoMock: true }, true]])('reads %j as %s', (over, expected) => {
    expect(parseFlowBundleInput(body(over)).ackNoMock).toBe(expected);
  });

  it.each(['true', 1, null])('refuses a non-boolean %j', (ackNoMock) => {
    expect(() => parseFlowBundleInput(body({ ackNoMock }))).toThrow(ValidationAppException);
  });

  it('keeps the flag through the replay of a frozen request', () => {
    const parsed = parseFlowBundleInput(body({ ackNoMock: true }));

    expect(parseFlowBundleInput(parsed).ackNoMock).toBe(true);
  });
});
