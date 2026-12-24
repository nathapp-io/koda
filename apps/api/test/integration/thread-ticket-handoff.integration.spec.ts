import { canRunDbTests } from '../helpers/test-environment';
/** ticket-spec-step US-004: thread ticket handoffs exercise the existing dispatch link, start and #231 rules. */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../src/generated/prisma/client';
import { grantKeys } from '../../src/approvals/test-helpers/approval-fixtures';
import { FLEET_CFG, type IFleetConfig } from '../../src/config/fleet.config';
import { PermissionCache } from '../../src/permissions/permission-cache';
import { resetDb } from '../helpers/reset-db';
import { bootHttpApp, data } from '../helpers/http-app';
import { FLEET_CAPS, seedFleetHttpWorld, type FleetHttpWorld } from '../helpers/fleet-fixtures';
import { fixtureDb } from '../helpers/action-context';
import type { RunnerCapabilities } from '../../src/fleet/common/protocol';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

describeIntegration('thread ticket handoffs (ticket-spec-step US-004)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let number = 0;
  let seq = 0;
  const server = () => app.getHttpServer();
  const auth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });

  const seedTicket = (status = 'CREATED') => prisma.ticket.create({ data: {
    projectId: world.projectId, number: ++number, type: 'TASK', title: `Thread handoff ${number}`, status,
  } });

  const threadFor = async (ticketRef?: string) => {
    const feature = `ticket-handoff-${++seq}`;
    const thread = data<{ id: string; repoId: string; feature: string; specPath: string }>(await request(server())
      .post('/api/projects/web/threads').set(auth()).send({ repoId: world.repoId, feature, title: feature,
        backend: { kind: 'native', model: 'm1' }, ...(ticketRef ? { ticketRef } : {}) }).expect(201));
    const runner = await prisma.runner.create({ data: {
      name: `thread-handoff-${seq}`, apiKeyHash: `thread-handoff-hash-${seq}`, os: 'linux', arch: 'x64', labels: [], capacity: 2,
      capabilities: { ...FLEET_CAPS, threadWrite: true, threadBackends: { native: ['m1'], acp: [] } } satisfies RunnerCapabilities as object, daemonVersion: '0.1.0', protocolVersion: 4,
      bootId: `thread-handoff-boot-${seq}`, enabled: true, lastSeenAt: new Date(), createdById: world.ids.root,
    } });
    await prisma.chatThread.update({ where: { id: thread.id }, data: { runnerId: runner.id } });
    await prisma.threadWorktree.updateMany({ where: { threadId: thread.id }, data: { specPublished: true } });
    await prisma.fleetJob.create({ data: { projectId: world.projectId, repoId: world.repoId, ref: `feat/${feature}`, command: 'PLAN', feature,
      planFrom: thread.specPath, profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev, threadId: thread.id,
      state: 'COMPLETED', pinnedRunnerId: runner.id } });
    return thread;
  };

  const run = (id: string, body: Record<string, unknown> = {}) => request(server()).post(`/api/projects/web/threads/${id}/run`).set(auth()).send(body);
  const waitForStatus = async (id: string, status: string) => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if ((await prisma.ticket.findUniqueOrThrow({ where: { id } })).status === status) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`ticket ${id} did not reach ${status}`);
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), prisma);
    app.get<IFleetConfig>(FLEET_CFG).threadsEnabled = true;
    await grantKeys(prisma, { type: 'USER', id: world.ids.dev }, ['project.read', 'thread.create', 'thread.plan', 'thread.run', 'fleet.job.dispatch', 'ticket.transition.start'], world.projectId);
    await app.get(PermissionCache).invalidate();
    const highest = await prisma.ticket.aggregate({ where: { projectId: world.projectId }, _max: { number: true } });
    number = highest._max.number ?? 0;
  }, 60_000);
  afterAll(async () => { await app?.close(); });

  it('AC-5/6: RUN links its job to the CREATED ticket and starts it after the commit effect', async () => {
    const ticket = await seedTicket();
    const thread = await threadFor(`WEB-${ticket.number}`);
    const result = data<{ job: { id: string; tickets: Array<{ ref: string }> } }>(await run(thread.id).expect(201));
    expect(result.job.tickets).toMatchObject([{ ref: `WEB-${ticket.number}` }]);
    expect(await prisma.fleetJobTicket.findMany({ where: { jobId: result.job.id } })).toMatchObject([{ ticketId: ticket.id }]);
    await waitForStatus(ticket.id, 'IN_PROGRESS');
  });

  it('AC-7/8: open VCS PR refuses an unacknowledged RUN and creates no job', async () => {
    const ticket = await seedTicket('IN_PROGRESS');
    const thread = await threadFor(`WEB-${ticket.number}`);
    await prisma.ticketLink.create({ data: { ticketId: ticket.id, url: `https://github.com/acme/app/pull/${ticket.number}`, provider: 'github', linkType: 'pr', source: 'vcs', prState: 'open' } });
    const before = await prisma.fleetJob.count({ where: { threadId: thread.id, command: 'RUN' } });
    await run(thread.id).expect(409);
    expect(await prisma.fleetJob.count({ where: { threadId: thread.id, command: 'RUN' } })).toBe(before);
  });

  it('AC-9: acknowledges the open-PR refusal and links the resulting RUN job', async () => {
    const ticket = await seedTicket('IN_PROGRESS');
    const thread = await threadFor(`WEB-${ticket.number}`);
    await prisma.ticketLink.create({ data: { ticketId: ticket.id, url: `https://github.com/acme/app/pull/${ticket.number}`, provider: 'github', linkType: 'pr', source: 'vcs', prState: 'draft' } });
    const result = data<{ job: { id: string; tickets: Array<{ ref: string }> } }>(await run(thread.id, { acknowledgeOpenPr: true }).expect(201));
    expect(result.job.tickets).toMatchObject([{ ref: `WEB-${ticket.number}` }]);
    expect(await prisma.fleetJobTicket.findMany({ where: { jobId: result.job.id } })).toMatchObject([{ ticketId: ticket.id }]);
  });

  it('AC-10: PLAN for a published thread with a CLOSED ticket dispatches without linking it', async () => {
    const ticket = await seedTicket('CLOSED');
    const thread = await threadFor();
    await prisma.chatThread.update({ where: { id: thread.id }, data: { ticketId: ticket.id } });
    const result = data<{ job: { id: string; tickets: unknown[] } }>(await request(server()).post(`/api/projects/web/threads/${thread.id}/plan`).set(auth()).send({}).expect(201));
    expect(result.job.tickets).toEqual([]);
    expect(await prisma.fleetJobTicket.count({ where: { jobId: result.job.id } })).toBe(0);
  });
});
