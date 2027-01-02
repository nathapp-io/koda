import { canRunDbTests } from '../../helpers/test-environment';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FleetFlowsService } from '../../../src/fleet/flows/fleet-flows.service';
import { FleetJobsService } from '../../../src/fleet/jobs/fleet-jobs.service';
import { openFlowTickets } from '../../../src/fleet/flows/domain/fleet-flow.domain';
import { FlowTicketActorService } from '../../../src/fleet/flows/flow-ticket-actor.service';
import { FleetJobTicketEffects } from '../../../src/fleet/tickets/fleet-job-ticket.effects';
import { FLEET_FLOW_STOPPED } from '../../../src/notifications/fleet/fleet-notification-events';
import { FanOutPublisher } from '../../../src/outbox/fan-out-publisher';
import { VcsPrSyncService } from '../../../src/vcs/vcs-pr-sync.service';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { FLOW_REVIEW_CAPS, insertRunner, seedFleetBase } from '../../helpers/fleet-fixtures';
import { bootHttpApp } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';

const integration = canRunDbTests() ? describe : describe.skip;
const SHA = 'a'.repeat(40);
const SPEC = '.nax/features/flow/spec.md';

integration('the tickets of a fleet flow (#849)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let flows: FleetFlowsService;
  let projectId: string;
  let repoId: string;
  let creatorId: string;
  let runnerId: string;
  let threadId: string;
  const now = new Date('2026-11-07T12:00:00.000Z');

  beforeAll(async () => {
    vi.stubEnv('FLEET_THREADS_ENABLED', 'true');
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    ({ projectId, repoId, adminId: creatorId } = await seedFleetBase(db));
    await db.project.update({ where: { id: projectId }, data: { key: 'FLOW' } });
    flows = app.get(FleetFlowsService);
  }, 60_000);

  afterAll(async () => { try { await app?.close(); } finally { vi.unstubAllEnvs(); } });

  beforeEach(async () => {
    await db.fleetJob.deleteMany({ where: { projectId } });
    await db.ticketActivity.deleteMany({ where: { ticket: { projectId } } });
    await db.comment.deleteMany({ where: { ticket: { projectId } } });
    await db.ticket.deleteMany({ where: { projectId } });
    await db.fleetPrReview.deleteMany();
    await db.fleetFlowFeature.deleteMany();
    await db.fleetFlow.deleteMany();
    await db.fleetJob.deleteMany({ where: { projectId } });
    await db.chatThread.deleteMany({ where: { projectId } });
    const runner = await insertRunner(db, { capabilities: FLOW_REVIEW_CAPS, name: `flow-runner-${Date.now()}`, createdById: creatorId });
    runnerId = runner.id;
    const thread = await db.chatThread.create({ data: {
      projectId, repoId, title: 'flow integration', createdById: creatorId,
      backend: { kind: 'native', model: 'm1' }, skills: [], feature: 'flow', specPath: SPEC,
      baseRef: 'main', runnerId,
      worktrees: { create: { repoId, feature: 'flow', baseRef: 'main', specPath: SPEC, publishedSha: SHA, specPublished: true, writtenPaths: [SPEC] } },
    } });
    threadId = thread.id;
    await db.chatThread.update({ where: { id: threadId }, data: {
      preApproval: { userId: creatorId, at: now.toISOString(), costCapUsd: '30' },
    } });
  });

  let n = 0;
  const key = async () => (await db.project.findUniqueOrThrow({ where: { id: projectId } })).key;
  async function newTicket(status = 'CREATED') {
    n += 1;
    const ticket = await db.ticket.create({ data: { projectId, number: n, type: 'BUG', title: `Ticket ${n}`, status, priority: 'MEDIUM' } });
    return { ...ticket, ref: `${await key()}-${n}` };
  }
  async function createFlow(tickets?: string[]) {
    return withTestActor({ type: 'USER', id: creatorId }, async () => (await flows.create({
      entry: 'THREAD', threadId,
      features: [{ feature: 'flow', specPath: SPEC, dependsOn: [], ...(tickets === undefined ? {} : { tickets }) }],
      roles: { reviewer: 'acp:claude', supervisor: 'native:fast' }, costCapUsd: '25',
    }, { type: 'USER', id: creatorId }, { projectId, now })).flow);
  }

  describe('at the start', () => {
    it('stores the named tickets and reads them back with the flow', async () => {
      const [first, second] = [await newTicket(), await newTicket('IN_PROGRESS')];
      const flow = await createFlow([second.ref, first.ref]);
      expect((await flows.findById(flow.id)).features[0].tickets).toEqual([
        { id: first.id, ref: first.ref, title: first.title, status: 'CREATED', deleted: false },
        { id: second.id, ref: second.ref, title: second.title, status: 'IN_PROGRESS', deleted: false },
      ]);
    });

    it('takes the open ticket of the thread when none is named, and none for an empty list', async () => {
      const own = await newTicket();
      await db.chatThread.update({ where: { id: threadId }, data: { ticketId: own.id } });
      const flow = await createFlow();
      expect(flow.features[0].tickets?.map(({ ref }) => ref)).toEqual([own.ref]);
      await db.fleetFlow.deleteMany();
      await db.chatThread.update({ where: { id: threadId }, data: { preApproval: { userId: creatorId, at: now.toISOString(), costCapUsd: '30' } } });
      expect((await createFlow([])).features[0].tickets).toEqual([]);
    });

    it('takes the ticket an earlier flow left along, unless the list is full', async () => {
      const left = await newTicket();
      const first = await createFlow([]);
      const again = async () => {
        await db.fleetFlow.update({ where: { id: first.id }, data: { state: 'STOPPED', ticketId: left.id } });
        await db.fleetFlow.deleteMany({ where: { id: { not: first.id } } });
        await db.chatThread.update({ where: { id: threadId }, data: { preApproval: { userId: creatorId, at: now.toISOString(), costCapUsd: '30' } } });
      };
      const named: string[] = [];
      for (let i = 0; i < 20; i += 1) named.push((await newTicket()).ref);
      await again();
      expect((await createFlow(named.slice(0, 1))).features[0].tickets?.map(({ ref }) => ref)).toEqual([left.ref, named[0]]);
      await again();
      const full = (await createFlow(named)).features[0].tickets?.map(({ ref }) => ref);
      expect(full).toHaveLength(20);
      expect(full).not.toContain(left.ref);
    });

    it('starts without the thread ticket once that is closed', async () => {
      const own = await newTicket('CLOSED');
      await db.chatThread.update({ where: { id: threadId }, data: { ticketId: own.id } });
      expect((await createFlow()).features[0].tickets).toEqual([]);
    });

    it('refuses a closed or unknown ticket by name and stores no flow', async () => {
      const closed = await newTicket('CLOSED');
      for (const ref of [closed.ref, `${await key()}-9999`, 'OTHER-1']) {
        await expect(createFlow([ref])).rejects.toMatchObject({ args: { reason: `ticket ${ref}` } });
      }
      expect(await db.fleetFlow.count({ where: { projectId } })).toBe(0);
    });
  });

  let PR = '';
  beforeAll(async () => {
    const repo = await db.fleetRepo.findUniqueOrThrow({ where: { id: repoId } });
    PR = `https://github.com/${repo.owner}/${repo.name}/pull/88`;
  });
  const seedRun = async (flowId: string, data: Record<string, unknown> = {}) => {
    const { features } = await db.fleetFlow.findUniqueOrThrow({ where: { id: flowId }, include: { features: { include: { tickets: true } } } });
    return db.fleetJob.create({ data: {
      // As the RUN dispatch links them.
      tickets: { create: features[0].tickets.map(({ ticketId }) => ({ ticketId })) },
      projectId, repoId, ref: 'feat/flow', command: 'RUN', feature: 'flow', profiles: [], maxCostUsd: '5', selectorLabels: [],
      requestedById: creatorId, flowId, flowFeatureId: features[0].id, flowStep: 'RUN', state: 'ESCALATED', resultPrUrl: PR, ...data,
    } });
  };
  let events = 0;
  /** As the outbox relay publishes it, so every handler of the event runs in its own context. */
  const stopped = (flowId: string, detail: string) => withTestActor({ type: 'SYSTEM', id: 'flow' }, () => app.get(FanOutPublisher).publish({
    id: `stop-${++events}`, type: FLEET_FLOW_STOPPED, payload: {
      flowId, projectId, feature: 'flow', stopReason: 'step_failed', detail, approverId: creatorId, creatorType: 'USER', creatorId,
    },
  } as never));
  const allow = () => db.chatThread.update({ where: { id: threadId }, data: { preApproval: { userId: creatorId, at: now.toISOString(), costCapUsd: '30' } } });
  const endFlow = (id: string) => db.fleetFlow.update({ where: { id }, data: { state: 'STOPPED' } });
  const merge = async () => {
    for (const link of await db.ticketLink.findMany({ where: { url: PR, prState: { not: 'merged' } }, include: { ticket: true } })) {
      await withTestActor({ type: 'SYSTEM', id: 'vcs' }, () => app.get(VcsPrSyncService).applyMergedPr(link as never, {
        number: 88, state: 'closed', draft: false, merged: true, mergedAt: now, mergedBy: 'octo', mergeSha: SHA, url: PR, title: 'x',
      }));
    }
  };
  const statusOf = async (id: string) => (await db.ticket.findUniqueOrThrow({ where: { id } })).status;

  describe('to the merge', () => {
    it('moves both tickets of one flow through its run, draft PR and merge, with no ticket of koda in between', async () => {
      const [a, b, closed] = [await newTicket(), await newTicket('VERIFIED'), await newTicket()];
      const flow = await createFlow([a.ref, b.ref, closed.ref]);
      await db.ticket.update({ where: { id: closed.id }, data: { status: 'CLOSED' } });
      const jobs = app.get(FleetJobsService);
      const actor = await app.get(FlowTicketActorService).forFlow(await flows.findById(flow.id));
      expect(actor).toMatchObject({ principal: { id: creatorId } });
      const open = openFlowTickets((await flows.findById(flow.id)).features[0]).map(({ ref }) => ref);
      const { job } = await withTestActor({ type: 'SYSTEM', id: 'flow' }, () => jobs.dispatch(creatorId, projectId, {
        repoId, command: 'RUN', ref: 'feat/flow', feature: 'flow', profiles: [], maxCostUsd: 5, ticketRefs: open,
      } as never, { flowId: flow.id, flowStep: 'RUN', flowFeatureId: flow.features[0].id, auditKey: 'system.flow.advance', ticketActor: actor }));
      expect([await statusOf(a.id), await statusOf(b.id), await statusOf(closed.id)]).toEqual(['IN_PROGRESS', 'IN_PROGRESS', 'CLOSED']);

      await db.fleetJob.update({ where: { id: job.id }, data: { state: 'ESCALATED', resultPrUrl: PR } });
      const effects = app.get(FleetJobTicketEffects);
      await withTestActor({ type: 'SYSTEM', id: 'flow' }, () => effects.onTerminal([job.id]));
      await stopped(flow.id, 'FIX job failed');
      await merge();

      for (const { id } of [a, b]) {
        expect(await statusOf(id)).toBe('VERIFY_FIX');
        const comments = await db.comment.findMany({ where: { ticketId: id }, orderBy: { createdAt: 'asc' } });
        expect(comments.map(({ type }) => type)).toEqual(['GENERAL', 'FIX_REPORT']);
      }
      expect(await statusOf(closed.id)).toBe('CLOSED');
      expect(await db.ticket.count({ where: { projectId } })).toBe(3);
    });

    it('keeps one ticket over three stopped flows without tickets, and the merge moves it', async () => {
      for (const detail of ['first', 'second', 'third']) {
        await allow();
        const flow = await createFlow([]);
        if (detail === 'third') {
          const run = await seedRun(flow.id);
          await withTestActor({ type: 'SYSTEM', id: 'flow' }, () => app.get(FleetJobTicketEffects).onTerminal([run.id]));
        }
        await stopped(flow.id, detail);
        await endFlow(flow.id);
      }
      const tickets = await db.ticket.findMany({ where: { projectId } });
      expect(tickets).toHaveLength(1);
      expect(await db.comment.count({ where: { ticketId: tickets[0].id } })).toBe(3);
      // The seeded run skipped the dispatch that starts its tickets.
      await db.ticket.update({ where: { id: tickets[0].id }, data: { status: 'IN_PROGRESS' } });
      await merge();
      expect(await statusOf(tickets[0].id)).toBe('VERIFY_FIX');
    });

    it('ties the first stop ticket to a run that exists already, so the merge moves it', async () => {
      const flow = await createFlow([]);
      await seedRun(flow.id);
      await stopped(flow.id, 'FIX job failed');
      const [ticket] = await db.ticket.findMany({ where: { projectId } });
      expect(ticket).toMatchObject({ title: 'Fleet flow: flow', status: 'IN_PROGRESS' });
      await merge();
      expect(await statusOf(ticket.id)).toBe('VERIFY_FIX');
    });
  });
});
