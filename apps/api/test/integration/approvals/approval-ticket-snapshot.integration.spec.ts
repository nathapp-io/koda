/**
 * SPEC approval-previews US-001 — a pending edit keeps the opening values of the fields it submits.
 *
 * The capture belongs to the transaction that opens the request (`ApprovalGate.openRequest`), so every
 * case here drives the real gate through the booted application: the real commands (the assistant's
 * `ticket.update` tool and the REST ticket route variants), the real policy resolver and the real
 * repository. Only the ticket rows are seeded, and only the one case that needs a write failure injects
 * one.
 */
import { randomUUID } from 'node:crypto';
import type { NathApplication } from '@nathapp/nestjs-app';
import { runWithActionContext } from '../../../src/action-context/action-context';
import type { ApprovalCommand } from '../../../src/approvals/approval-command.registry';
import { ApprovalCommandRegistry } from '../../../src/approvals/approval-command.registry';
import { ApprovalGate, type GateOutcome } from '../../../src/approvals/approval-gate.service';
import type { ApprovalRequestRecord } from '../../../src/approvals/domain/approval.domain';
import { PrismaApprovalRequestRepository } from '../../../src/approvals/prisma-approval-request.repository';
import { seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const PROJECT_ID = 'snapshot-p1';
const PROJECT_KEY = 'KOD';
const PROJECT_SLUG = 'snapshot-kod';
const OTHER_PROJECT_ID = 'snapshot-p2';
const OTHER_PROJECT_KEY = 'OTH';
const OTHER_PROJECT_SLUG = 'snapshot-oth';
const AGENT = { type: 'AGENT', id: 'snapshot-a1' } as const;
const USER = { type: 'USER', id: 'snapshot-u1' } as const;

interface TicketSeed {
  number: number;
  projectId?: string;
  title?: string;
  description?: string | null;
  priority?: string;
  status?: string;
  type?: string;
  deletedAt?: Date | null;
}

(canRunDbTests() ? describe : describe.skip)('ApprovalTicketSnapshot capture through ApprovalGate', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let gate: ApprovalGate;
  let repository: PrismaApprovalRequestRepository;
  let nextNumber = 1000;

  const agent = <T>(fn: () => Promise<T>) => withTestActor(AGENT, fn);
  const assistant = <T>(fn: () => Promise<T>) => runWithActionContext(
    { actor: { type: 'SYSTEM', id: 'assistant' }, onBehalfOf: USER, origin: 'mcp' },
    fn,
  );
  const pending = <TResult,>(outcome: GateOutcome<TResult>): ApprovalRequestRecord => {
    if (outcome.status !== 'pending') throw new Error(`expected a pending outcome, got ${outcome.status}`);
    return outcome.request;
  };
  const seedTicket = (seed: TicketSeed) => db.ticket.create({ data: {
    projectId: seed.projectId ?? PROJECT_ID,
    number: seed.number,
    type: seed.type ?? 'BUG',
    title: seed.title ?? `snapshot ticket ${seed.number}`,
    description: seed.description ?? null,
    priority: seed.priority ?? 'MEDIUM',
    status: seed.status ?? 'CREATED',
    ...(seed.deletedAt === undefined ? {} : { deletedAt: seed.deletedAt }),
  } });
  const freshNumber = () => nextNumber++;

  /** The assistant `koda_update_ticket` gate call: the MCP wrapper, whose thread and job are null. */
  const openAssistantEdit = async (
    args: Record<string, unknown>,
    wrapperProjectId: string = PROJECT_ID,
  ): Promise<ApprovalRequestRecord> => pending(await assistant(() => gate.gate('ticket.update', {
    projectId: wrapperProjectId, threadId: null, jobId: null, args,
  }, { projectId: PROJECT_ID })));

  /** The REST `PATCH /tickets/:ref` gate call, exactly as `TicketsController.update` builds it. */
  const openRestEdit = async (
    ref: string,
    patch: Record<string, unknown>,
    opts: { key?: string; variant?: string; alsoKeys?: readonly string[] } = {},
  ): Promise<ApprovalRequestRecord> => pending(await agent(() => gate.gate(
    opts.key ?? 'ticket.update',
    { slug: PROJECT_SLUG, ref, patch },
    {
      projectId: PROJECT_ID,
      variant: opts.variant ?? 'rest:tickets.update',
      ...(opts.alsoKeys === undefined ? {} : { alsoKeys: opts.alsoKeys }),
    },
  )));

  const snapshotOf = (requestId: string) => db.approvalTicketSnapshot.findUnique({ where: { requestId } });
  const snapshotCount = (requestId: string) => db.approvalTicketSnapshot.count({ where: { requestId } });
  const waitPolicy = (key: string) => seedWaitPolicy(db, key, PROJECT_ID);

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    gate = app.get(ApprovalGate, { strict: false });
    repository = app.get(PrismaApprovalRequestRepository, { strict: false });
    await db.project.createMany({ data: [
      { id: PROJECT_ID, slug: PROJECT_SLUG, key: PROJECT_KEY, name: 'Snapshot project' },
      { id: OTHER_PROJECT_ID, slug: OTHER_PROJECT_SLUG, key: OTHER_PROJECT_KEY, name: 'Other project' },
    ] });
    // A redeem variant of the same key: its request is released, never run, so it keeps no comparison.
    const redeemEdit: ApprovalCommand = {
      key: 'ticket.update',
      variant: 'test:redeem-edit',
      parse: (input: unknown) => input,
      redeem: {},
      execute: async () => 'done',
    };
    app.get(ApprovalCommandRegistry, { strict: false }).register(redeemEdit);
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
  });

  beforeEach(async () => {
    await db.approvalTicketSnapshot.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
    await db.outboxEvent.deleteMany({ where: { type: 'approval_request_changed' } });
  });

  it('AC-1: calls captureTicketBefore once with the request it created', async () => {
    const ticket = await seedTicket({ number: freshNumber(), title: 'Capture target' });
    const capture = vi.spyOn(repository, 'captureTicketBefore');

    const request = await openAssistantEdit({ ref: `${PROJECT_KEY}-${ticket.number}`, title: 'A new title' });

    expect(capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: request.id, permissionKey: 'ticket.update', projectId: PROJECT_ID,
    }));
    // The capture is what actually persisted the snapshot, not a second path.
    expect(await snapshotOf(request.id)).toMatchObject({ ticketId: ticket.id });
  });

  it('AC-2: a repeated identical call after a ticket edit captures nothing a second time', async () => {
    const ticket = await seedTicket({ number: freshNumber(), title: 'Original title' });
    const capture = vi.spyOn(repository, 'captureTicketBefore');
    const first = await openAssistantEdit({ ref: `${PROJECT_KEY}-${ticket.number}`, title: 'Proposed title' });

    await db.ticket.update({ where: { id: ticket.id }, data: { title: 'Edited after the ask' } });
    const second = await openAssistantEdit({ ref: `${PROJECT_KEY}-${ticket.number}`, title: 'Proposed title' });

    expect(second.id).toBe(first.id);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(await db.approvalTicketSnapshot.count()).toBe(1);
    // The one snapshot still holds the value read when the request opened.
    expect((await snapshotOf(first.id))?.before).toEqual({ title: 'Original title' });
  });

  it('AC-3: an MCP assistant edit of KOD-42 keeps only the submitted originals, with a null description', async () => {
    const ticket = await seedTicket({
      number: 42, title: 'Save fails on reconnect', description: null, priority: 'LOW', status: 'VERIFIED',
    });

    const request = await openAssistantEdit({
      ref: `${PROJECT_KEY}-42`, title: 'Draft is lost on reconnect', description: 'Restore the unsent draft before retrying.',
    });

    const snapshot = await snapshotOf(request.id);
    expect(snapshot).toMatchObject({ projectId: PROJECT_ID, ticketId: ticket.id });
    // Only title and description were submitted: the priority and status the ticket also has are absent.
    expect(snapshot?.before).toEqual({ title: 'Save fails on reconnect', description: null });
    // MCP submits a null thread and job, and the frozen input keeps them.
    expect(request.input).toEqual({
      projectId: PROJECT_ID, threadId: null, jobId: null,
      args: { ref: `${PROJECT_KEY}-42`, title: 'Draft is lost on reconnect', description: 'Restore the unsent draft before retrying.' },
    });
  });

  it('AC-4: a REST edit resolves a ticket id to the matching non-deleted ticket in the request project', async () => {
    await waitPolicy('ticket.update');
    const ticket = await seedTicket({ number: freshNumber(), title: 'Resolved by id', priority: 'MEDIUM' });

    const request = await openRestEdit(ticket.id, { priority: 'HIGH' });

    const snapshot = await snapshotOf(request.id);
    expect(snapshot).toMatchObject({ projectId: PROJECT_ID, ticketId: ticket.id });
    expect(snapshot?.before).toEqual({ priority: 'MEDIUM' });
  });

  it('AC-5: a REST status patch keeps the original status and its submitted companion fields together', async () => {
    await waitPolicy('ticket.update');
    await waitPolicy('ticket.transition.start');
    const ticket = await seedTicket({
      number: freshNumber(), title: 'Start me', description: 'Original description', status: 'CREATED', type: 'TASK',
    });

    const request = await openRestEdit(`${PROJECT_KEY}-${ticket.number}`,
      { status: 'IN_PROGRESS', title: 'Started', description: null, type: 'BUG' },
      { key: 'ticket.transition.start', variant: 'rest:tickets.update-status', alsoKeys: ['ticket.update'] });

    expect(request).toMatchObject({ permissionKey: 'ticket.transition.start', projectId: PROJECT_ID });
    // The submitted `description: null` clears the field; the value it replaces is the original text.
    expect((await snapshotOf(request.id))?.before).toEqual({
      title: 'Start me', description: 'Original description', type: 'TASK', status: 'CREATED',
    });
  });

  it('AC-6: masks a Bearer credential in the captured title and leaves the frozen input alone', async () => {
    const ticket = await seedTicket({
      number: freshNumber(), title: 'Rotate the build credential with Authorization: Bearer abcdefghijklmnop',
    });
    const proposed = 'Rotate the build credential with Authorization: Bearer zyxwvutsrqponmlk';

    const request = await openAssistantEdit({ ref: `${PROJECT_KEY}-${ticket.number}`, title: proposed });

    expect((await snapshotOf(request.id))?.before).toEqual({
      title: 'Rotate the build credential with Authorization: Bearer [masked]',
    });
    // The command's frozen input is what the executor runs; masking is the snapshot's alone.
    expect(request.input).toMatchObject({ args: { title: proposed } });
  });

  it('AC-7: stores the same frozen input for an edit whatever the ticket originally held', async () => {
    await waitPolicy('ticket.update');
    const ticket = await seedTicket({ number: freshNumber(), title: 'First original' });
    const first = await openRestEdit(`${PROJECT_KEY}-${ticket.number}`, { title: 'Proposed title' });
    // Supersede the ask and change the ticket, so the second call opens a second request.
    await db.approvalRequest.update({ where: { id: first.id }, data: { status: 'cancelled' } });
    await db.ticket.update({ where: { id: ticket.id }, data: { title: 'Second original' } });

    const second = await openRestEdit(`${PROJECT_KEY}-${ticket.number}`, { title: 'Proposed title' });

    expect(second.id).not.toBe(first.id);
    const [storedFirst, storedSecond] = await Promise.all([
      db.approvalRequest.findUniqueOrThrow({ where: { id: first.id } }),
      db.approvalRequest.findUniqueOrThrow({ where: { id: second.id } }),
    ]);
    expect(storedSecond.input).toEqual(storedFirst.input);
    expect(storedSecond.inputHash).toBe(storedFirst.inputHash);
    // The originals the snapshot keeps are the only thing the ticket change moves.
    expect((await snapshotOf(first.id))?.before).toEqual({ title: 'First original' });
    expect((await snapshotOf(second.id))?.before).toEqual({ title: 'Second original' });
  });

  it('AC-8: opens without a snapshot for a missing, deleted, foreign or prefix-mismatched ticket', async () => {
    await waitPolicy('ticket.update');
    const foreignProjectTicket = await seedTicket({ number: freshNumber(), projectId: OTHER_PROJECT_ID });
    await seedTicket({ number: 50, deletedAt: new Date() });

    const requests = [
      await openAssistantEdit({ ref: `${PROJECT_KEY}-999999`, title: 'missing' }),
      await openAssistantEdit({ ref: `${PROJECT_KEY}-50`, title: 'deleted' }),
      await openRestEdit(foreignProjectTicket.id, { title: 'foreign' }),
      // The project owns number 42 in the other case; a foreign prefix never resolves here either way.
      await openAssistantEdit({ ref: `${OTHER_PROJECT_KEY}-42`, title: 'prefix' }),
      // A reference past the column's range names no ticket at all: it must open, not fail the lookup.
      await openAssistantEdit({ ref: `${PROJECT_KEY}-2147483648`, title: 'out of range' }),
      await openRestEdit(`${PROJECT_KEY}-2147483648`, { title: 'out of range too' }),
    ];

    for (const request of requests) expect(await snapshotCount(request.id)).toBe(0);
    expect(await db.approvalTicketSnapshot.count()).toBe(0);
    // Every one of them opened normally.
    expect(await db.approvalRequest.count()).toBe(requests.length);
  });

  it('AC-9: skips capture for contradictory scope, a malformed edit, a redeem request and a non-update', async () => {
    await waitPolicy('ticket.update');
    await waitPolicy('ticket.transition.start');
    const ticket = await seedTicket({ number: freshNumber(), title: 'Untouched' });
    const ref = `${PROJECT_KEY}-${ticket.number}`;

    // (a) The assistant wrapper names a project that is not the request's.
    const contradictory = await openAssistantEdit({ ref, title: 'contradictory' }, OTHER_PROJECT_ID);
    // (b) A REST patch that submits none of the fields a comparison keeps.
    const malformed = await openRestEdit(ref, {});
    // (c) A redeem request: same REST shape, a command whose approval only releases it.
    const redeemed = await openRestEdit(ref, { title: 'redeemable' }, { variant: 'test:redeem-edit' });
    // (d) A transition command that submits no patch at all: its body is not an update.
    const transition = pending(await agent(() => gate.gate(
      'ticket.transition.start', { slug: PROJECT_SLUG, ref }, { projectId: PROJECT_ID, variant: 'rest:tickets.start' },
    )));

    expect(redeemed.redeem).toBe(true);
    expect(transition.permissionKey).toBe('ticket.transition.start');
    for (const request of [contradictory, malformed, redeemed, transition]) {
      expect(await snapshotCount(request.id)).toBe(0);
    }
    expect(await db.approvalTicketSnapshot.count()).toBe(0);
  });

  it('AC-10: a snapshot write failure rolls the pending request back', async () => {
    await waitPolicy('ticket.update');
    const ticket = await seedTicket({ number: freshNumber() });
    const capture = vi.spyOn(repository, 'captureTicketBefore').mockRejectedValueOnce(new Error('snapshot write failed'));

    await expect(openRestEdit(`${PROJECT_KEY}-${ticket.number}`, { title: 'never commits' }))
      .rejects.toThrow('snapshot write failed');

    expect(capture).toHaveBeenCalledTimes(1);
    // The request row and its outbox event went with the failed capture.
    expect(await db.approvalRequest.count()).toBe(0);
    expect(await db.outboxEvent.count({ where: { type: 'approval_request_changed' } })).toBe(0);
    expect(await db.approvalTicketSnapshot.count()).toBe(0);
  });

  it('AC-11: the retention purge of a captured request leaves no snapshot behind', async () => {
    await waitPolicy('ticket.update');
    const ticket = await seedTicket({ number: freshNumber() });
    const request = await openRestEdit(`${PROJECT_KEY}-${ticket.number}`, { title: 'purged' });
    expect(await snapshotCount(request.id)).toBe(1);
    await db.approvalRequest.update({
      where: { id: request.id }, data: { status: 'rejected', settledAt: new Date(), decidedAt: new Date() },
    });

    const purged = await agent(() => repository.deleteSettledBefore(new Date(Date.now() + 60_000)));

    expect(purged).toBe(1);
    expect(await db.approvalRequest.count()).toBe(0);
    expect(await db.approvalTicketSnapshot.count()).toBe(0);
  });

  it('AC-12: a pending ticket.assign opens normally and keeps no snapshot', async () => {
    await waitPolicy('ticket.assign');
    const ticket = await seedTicket({ number: freshNumber(), title: 'Assign me' });

    const request = pending(await agent(() => gate.gate('ticket.assign', {
      slug: PROJECT_SLUG, ref: `${PROJECT_KEY}-${ticket.number}`, assignee: { agentId: `c${randomUUID().replaceAll('-', '').slice(0, 20)}` },
    }, { projectId: PROJECT_ID, variant: 'rest:tickets.assign' })));

    expect(request).toMatchObject({ status: 'pending', permissionKey: 'ticket.assign' });
    expect(await snapshotCount(request.id)).toBe(0);
    expect(await db.approvalTicketSnapshot.count()).toBe(0);
    expect(await db.approvalRequest.count()).toBe(1);
  });
});
