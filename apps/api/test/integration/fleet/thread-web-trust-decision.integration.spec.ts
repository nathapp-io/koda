import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-web-trust US-005 — a web trust grant rides the approval decision on both routes (PG).
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/thread-web-trust-decision.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, seedFleetHttpAgent, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const FUTURE = '2999-01-01T00:00:00.000Z';
const PAST = '2000-01-01T00:00:00.000Z';
const GRANT = { grant: 'until-next-read', throughReadCount: 5 };
const read = (seq: number) => ({ seq, title: `t${seq}`, url: `https://example.com/${seq}` });
const COMPLETE = { readCount: 5, incomplete: false, reads: [1, 2, 3, 4, 5].map(read) };
const INCOMPLETE = { readCount: 5, incomplete: true, reads: [read(4), read(5)] };

const entry = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  requestId: 'req1', tool: 'web_fetch', summary: 'Fetch a page', expiresAt: FUTURE, webExposure: true, ...extra,
});

describeIntegration('thread web trust decisions (PG, US-005)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    app.get<IFleetConfig>(FLEET_CFG).threadsEnabled = true;
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'trust-runner');
    agent = await seedFleetHttpAgent(server, world.tokens.root);
    await grantKeys(prisma, { type: 'AGENT', id: agent.id }, ['project.read', 'thread.answer'], world.projectId);
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 1 } });
  }, 90_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => resetThrottle(app));

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const fresh = (name: string): Promise<ThreadJobSeed> => seedThreadJobFor(prisma, world, runner, { feature: name });
  const pending = (s: ThreadJobSeed, row: Record<string, unknown>) =>
    prisma.chatThread.update({ where: { id: s.threadId }, data: { pendingApprovals: [row] } });
  const decide = (s: ThreadJobSeed, body: unknown) =>
    request(server).post(`/api/projects/web/threads/${s.threadId}/approvals/req1`).set(auth(world.tokens.dev)).send(body as object);
  /** A workspace thread owned by the agent with a RUNNING session, holding `row` as its pending approval. */
  const workspace = async (row: Record<string, unknown>) => {
    const thread = await prisma.chatThread.create({
      data: {
        kind: 'WORKSPACE', projectId: world.projectId, repoId: null, baseRef: null, feature: null, title: 'Workspace trust',
        createdById: agent.id, createdByType: 'AGENT', backend: { kind: 'native', model: 'm1' }, skills: [], pendingApprovals: [row],
      },
    });
    const wr = await prisma.runner.create({
      data: {
        name: `trust-ws-${thread.id}`, apiKeyHash: `trust-ws-${thread.id}`, os: 'linux', arch: 'x64', labels: [], capacity: 1,
        capabilities: { ...FLEET_CAPS, threadWrite: true }, daemonVersion: '0.1.0', protocolVersion: 4, bootId: `trust-ws-${thread.id}`,
        enabled: true, lastSeenAt: new Date(), createdById: world.ids.root,
      },
    });
    const job = await prisma.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'main', command: 'THREAD', feature: `thread-${thread.id}`, profiles: [],
        maxCostUsd: 5, selectorLabels: [], requestedById: agent.id, requestedByType: 'AGENT', threadId: thread.id,
        runnerId: wr.id, state: 'RUNNING', leaseEpoch: 3,
      },
    });
    await prisma.fleetThreadTurn.create({
      data: { jobId: job.id, threadId: thread.id, action: 'SESSION', initialMessageId: null, instructions: '', backend: { kind: 'native', model: 'm1' }, skills: [], resume: false },
    });
    return { threadId: thread.id, jobId: job.id };
  };
  const decideWs = (threadId: string, body: unknown) =>
    request(server).post(`/api/threads/${threadId}/approvals/req1`).set(auth(agent.apiKey)).send(body as object);
  const commandsOf = (s: ThreadJobSeed) => prisma.fleetCommand.findMany({ where: { jobId: s.jobId } });

  it('AC-1/3/14: the confirmed grant on an incomplete review queues it with confirmOmitted and audits it', async () => {
    const s = await fresh('trust-confirmed');
    await pending(s, entry({ webReview: INCOMPLETE }));
    const res = await decide(s, { decision: 'allow', webTrust: { ...GRANT, confirmOmitted: true } }).expect(200);
    expect(data(res)).toEqual({});
    expect(await commandsOf(s)).toEqual([expect.objectContaining({
      type: 'THREAD_ANSWER', jobId: s.jobId, leaseEpoch: 1,
      payload: { requestId: 'req1', decision: 'allow', webTrust: { ...GRANT, confirmOmitted: true } },
    })]);
    expect(await prisma.auditEntry.findFirst({ where: { resourceId: s.threadId, key: 'thread.answer' } }))
      .toMatchObject({ summary: 'queued until-next-read through 5 for req1 confirmedOmitted=true' });
  });

  it('AC-2/3: the workspace route queues an unconfirmed grant on a complete review', async () => {
    const w = await workspace(entry({ webReview: COMPLETE }));
    const res = await decideWs(w.threadId, { decision: 'allow', webTrust: GRANT }).expect(200);
    expect(data(res)).toEqual({});
    expect(await prisma.fleetCommand.findMany({ where: { jobId: w.jobId } })).toEqual([expect.objectContaining({
      type: 'THREAD_ANSWER', leaseEpoch: 3, payload: { requestId: 'req1', decision: 'allow', webTrust: GRANT },
    })]);
  });

  it('AC-4: malformed grants answer 400 on both routes and queue nothing', async () => {
    const s = await fresh('trust-400');
    await pending(s, entry({ webReview: COMPLETE }));
    const bodies = [
      { decision: 'allow', webTrust: null }, { decision: 'allow', webTrust: { ...GRANT, extra: 1 } },
      { decision: 'allow', webTrust: { ...GRANT, grant: 'forever' } }, { decision: 'allow', webTrust: { ...GRANT, throughReadCount: 0 } },
      { decision: 'allow', webTrust: { ...GRANT, throughReadCount: 2 ** 60 } },
      { decision: 'allow', webTrust: { ...GRANT, confirmOmitted: false } }, { decision: 'deny', webTrust: GRANT },
    ];
    const w = await workspace(entry({ webReview: COMPLETE }));
    for (const body of bodies) {
      await decide(s, body).expect(400);
      await decideWs(w.threadId, body).expect(400);
    }
    expect(await commandsOf(s)).toEqual([]);
    expect(await prisma.fleetCommand.findMany({ where: { jobId: w.jobId } })).toEqual([]);
  });

  it('AC-5/6: absent, expired, non-web, snapshotless, mismatched or unconfirmed incomplete grants answer 409', async () => {
    const rows: Array<Record<string, unknown>> = [
      entry({ webReview: COMPLETE, requestId: 'other' }), entry({ webReview: COMPLETE, expiresAt: PAST }),
      entry({ webReview: COMPLETE, webExposure: undefined }), entry(), entry({ webReview: { ...COMPLETE, readCount: 6, reads: [1, 2, 3, 4, 5, 6].map(read) } }),
      entry({ webReview: INCOMPLETE }),
    ];
    for (const row of rows) {
      const s = await fresh(`trust-409-${rows.indexOf(row)}`);
      await pending(s, row);
      await decide(s, { decision: 'allow', webTrust: GRANT }).expect(409);
      expect(await commandsOf(s)).toEqual([]);
      const w = await workspace(row);
      await decideWs(w.threadId, { decision: 'allow', webTrust: GRANT }).expect(409);
      expect(await prisma.fleetCommand.findMany({ where: { jobId: w.jobId } })).toEqual([]);
    }
  });

  it('a plain allow without webTrust is unchanged', async () => {
    const s = await fresh('trust-plain');
    await pending(s, entry({ webReview: COMPLETE }));
    await decide(s, { decision: 'allow' }).expect(200);
    expect(await commandsOf(s)).toEqual([expect.objectContaining({ payload: { requestId: 'req1', decision: 'allow' } })]);
  });
});
