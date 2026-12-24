import { canRunDbTests } from '../../helpers/test-environment';
/* eslint-disable @typescript-eslint/no-non-null-assertion -- the brief's test code asserts presence with toBeDefined and then uses ! */
/**
 * Fleet S1.5 slice 2a — relay loop over HTTP: report ask -> approval -> decide -> APPROVAL_ANSWER -> ack -> delivery;
 * expiry; job-end cleanup; idempotent re-report; placement relay misfit.
 *
 * Permissions P3 US-006: the ask is an `ApprovalRequest` with a `FleetApprovalAsk` link, so the relay assertions read
 * those two tables and a decide goes through the engine route (`POST /api/approvals/:id/decisions`). The fleet decide
 * adapter and the delivery recorder are US-010/US-008.
 *
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-approval-relay.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import type { ApprovalRequestEventPayload, SyncRequest, SyncResponse } from '@nathapp/fleet-protocol';
import { ApprovalPolicyService } from '../../../src/approvals/approval-policy.service';
import { ApprovalRequestExpirySweeper } from '../../../src/approvals/approval-request-expiry.sweeper';
import { MAX_ASKS_CLOSED_PER_CALL } from '../../../src/fleet/approvals/approval-closer';
import { ApprovalJobEndSweeper } from '../../../src/fleet/approvals/approval-job-end.sweeper';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, seedFleetHttpWorld, syncBody } from '../../helpers/fleet-fixtures';
import { OutboxRelay } from '@nathapp/nestjs-outbox';
import { PrismaOutboxStore } from '../../../src/outbox/prisma-outbox.store';
import { ProjectEventBus } from '../../../src/live/project-event-bus';
import type { LiveEvent } from '../../../src/live/live-event';
import { seedFleetAsk } from '../../helpers/fleet-ask-fixtures';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 20_000 }); // idle syncs here (no commands, no acks) wait the full FLEET_SYNC_WAIT_MS

const ask = (naxAskId: string, deadlineMs = 300_000, over: Partial<ApprovalRequestEventPayload> = {}): ApprovalRequestEventPayload => ({
  naxAskId, deadlineAt: new Date(Date.now() + deadlineMs).toISOString(), command: 'bun run test', commandTruncated: false,
  maskedCount: 0, root: '/work/repo', stage: 'execution', storyId: 'US-001', featureName: 'relay', reason: 'matched ask rule',
  options: ['allow', 'allow-remember', 'deny'], ...over,
});

describeIntegration('fleet approval relay (S1.5 2a, PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: Awaited<ReturnType<typeof seedFleetHttpWorld>>;
  let runner: { runnerId: string; apiKey: string };
  const saved = process.env.FLEET_SYNC_WAIT_MS;
  /** The relay capability this file last pushed for the shared runner; `null` until a case states one. */
  let relayEnabled: boolean | null = null;
  /** The runner's enrollment capabilities: what `afterEach` restores, whatever a case pushed. */
  let baselineCapabilities: Prisma.InputJsonValue;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const sync = async (over: Partial<SyncRequest> = {}) =>
    data<SyncResponse>(await request(server).post('/api/fleet/runner/sync').set(auth(runner.apiKey)).send(syncBody({ protocolVersion: 2, ...over })).expect(200));
  /**
   * The relay capability is runner state, not a per-case fixture: a case that needs it says so, and `afterEach` puts the
   * runner back to the enrollment baseline, so a case never inherits another's capabilities and the no-relay case below
   * keeps its meaning in any order (and under `--sequence.shuffle`).
   */
  const setRelay = async (relay: boolean): Promise<void> => {
    if (relayEnabled === relay) return;
    await sync({ capabilities: relay ? { ...FLEET_CAPS, approvals: { relay: true } } : FLEET_CAPS });
    relayEnabled = relay;
  };
  const enableRelay = (): Promise<void> => setRelay(true);
  const disableRelay = (): Promise<void> => setRelay(false);
  const dispatch = (body: object, expected = 201) =>
    request(server).post('/api/projects/web/fleet/jobs').set(auth(world.tokens.dev)).send({ repoId: world.repoId, command: 'RUN', maxCostUsd: 5, ...body }).expect(expected);

  /** The ask links of a job, oldest request first. */
  const linksOf = (jobId: string) =>
    prisma.fleetApprovalAsk.findMany({ where: { jobId }, orderBy: [{ createdAt: 'asc' }, { requestId: 'asc' }] });
  const requestsOf = async (jobId: string) =>
    Promise.all((await linksOf(jobId)).map((link) => prisma.approvalRequest.findUniqueOrThrow({ where: { id: link.requestId } })));
  const requestOf = (id: string) => prisma.approvalRequest.findUniqueOrThrow({ where: { id } });
  /** The engine's decide route: a developer holds `approval.decide@fleet.job.shell.escalate` in `web`. */
  const decide = (id: string, token: string, body: object = { decision: 'approve' }) =>
    request(server).post(`/api/approvals/${id}/decisions`).set(auth(token)).send(body);
  /** The fleet activity rows of one job, optionally only one action. */
  const activity = (jobId: string, action?: string) =>
    prisma.fleetActivity.findMany({ where: { jobId, ...(action === undefined ? {} : { action }) }, orderBy: { createdAt: 'asc' } });
  /** The `runner.sync` audit entries of one resource, optionally only those whose summary starts with a prefix. */
  const auditRows = (resourceId: string, summaryStartsWith?: string) =>
    prisma.auditEntry.findMany({
      where: { resourceId, key: 'runner.sync', ...(summaryStartsWith === undefined ? {} : { summary: { startsWith: summaryStartsWith } }) },
      orderBy: { createdAt: 'asc' },
    });

  /**
   * One repo and one runner: placement refuses a second job on a busy repo (`busy_repo`), so every test that starts a
   * job ends it with `finish` (UPLOADING then COMPLETED, as runner-sync-lifecycle.integration.spec.ts does).
   */
  const finish = (jobId: string, leaseEpoch: number, seq: number, fromUploading = false) =>
    sync({ jobs: [{ jobId, leaseEpoch, events: [
      ...(fromUploading ? [] : [{ seq, type: 'state' as const, payload: { to: 'UPLOADING' as const } }]),
      { seq: fromUploading ? seq : seq + 1, type: 'state' as const, payload: { to: 'COMPLETED' as const } },
    ] }] });

  /** ASSIGN -> ack -> RUNNING at seq 1; returns the job id and its epoch. */
  async function startRunning(
    feature: string,
    body: { bashMode?: string; approvalTimeoutSec?: number } = {},
  ): Promise<{ jobId: string; leaseEpoch: number }> {
    const bashMode = body.bashMode ?? 'escalate';
    const approvalTimeoutSec = body.approvalTimeoutSec ?? 600;
    const jobId = data<{ job: { id: string } }>(await dispatch({ feature, bashMode, approvalTimeoutSec })).job.id;
    const assign = (await sync({ freeSlots: 1 })).commands.find((c) => c.type === 'ASSIGN' && c.jobId === jobId);
    if (!assign) throw new Error(`no ASSIGN for ${feature}`);
    expect(assign.payload).toEqual(expect.objectContaining({ bashMode, approvalTimeoutSec }));
    await sync({ commandAcks: [{ commandId: assign.commandId, leaseEpoch: assign.leaseEpoch, result: 'ok' }],
      jobs: [{ jobId, leaseEpoch: assign.leaseEpoch, events: [{ seq: 1, type: 'state', payload: { to: 'RUNNING' } }] }] });
    return { jobId, leaseEpoch: assign.leaseEpoch };
  }

  /** A project policy that resolves `fleet.job.shell.escalate` to `none`, for the length of `fn`. */
  async function withoutApprovalForShell(fn: () => Promise<void>): Promise<void> {
    const policies = app.get(ApprovalPolicyService, { strict: false });
    const policy = await withTestActor({ type: 'USER', id: world.ids.root }, () =>
      policies.create({ projectId: world.projectId, permissionPattern: 'fleet.job.shell.escalate', appliesTo: { kind: 'all' }, mode: 'none' }));
    try {
      await fn();
    } finally {
      await prisma.approvalPolicy.delete({ where: { id: policy.id } });
    }
  }

  /**
   * Holds `SELECT ... FOR UPDATE` on a request row from another connection while `fn` runs, then rolls back: the
   * fleet's close must skip a request an in-flight decide or execute holds (US-006 AC-14).
   */
  async function whileRequestHeld<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ApprovalRequest" WHERE "id" = ${requestId} FOR UPDATE`;
      locked();
      await released;
    }, { maxWait: 10_000, timeout: 30_000 });
    await isLocked;
    try {
      return await fn();
    } finally {
      release();
      await holder;
    }
  }

  beforeAll(async () => {
    process.env.FLEET_SYNC_WAIT_MS = '800';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'relay-1');
    baselineCapabilities = (await prisma.runner.findUniqueOrThrow({
      where: { id: runner.runnerId }, select: { capabilities: true },
    })).capabilities as Prisma.InputJsonValue;
  });
  afterAll(async () => {
    await app.close();
    if (saved === undefined) delete process.env.FLEET_SYNC_WAIT_MS;
    else process.env.FLEET_SYNC_WAIT_MS = saved;
  });
  /**
   * Placement refuses a job whose repo, or whose runner slot, is already busy (`busy_repo` / `capacity`), so a test
   * that dies before its `finish` used to turn every later test of this file into a misleading `no ASSIGN` failure
   * (review fix round 1). Closing whatever a test left non-terminal keeps the failure count naming real failures.
   * This is fixture hygiene, not a job transition: no runner report produces it, and `finish` is still the path every
   * passing test takes.
   *
   * The runner is shared by every case, so its capabilities are reset here too (M2): a case that turns the relay on
   * must not hand that capability — or a still-busy slot — to the next one.
   */
  afterEach(async () => {
    if (relayEnabled !== null) {
      await prisma.runner.update({ where: { id: runner.runnerId }, data: { capabilities: baselineCapabilities } });
      relayEnabled = null;
    }
    const active = await prisma.fleetJob.findMany({
      where: { state: { in: ['QUEUED', 'ASSIGNED', 'RUNNING', 'UPLOADING'] } },
      select: { id: true },
    });
    if (active.length === 0) return;
    await prisma.fleetJob.updateMany({ where: { id: { in: active.map((job) => job.id) } }, data: { state: 'CANCELLED' } });
  });

  it('retired live AC-1: relay open and engine rejection publish only approval_request', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('engine-live-reject');
    const seen: LiveEvent[] = [];
    const unsubscribe = app.get(ProjectEventBus).subscribe(world.projectId, event => seen.push(event));
    try {
      await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-000000e1') }] }] });
      const [opened] = await requestsOf(jobId);
      await app.get(OutboxRelay).dispatchPendingBatch();
      await decide(opened.id, world.tokens.root, { decision: 'reject' }).expect(200);
      await app.get(OutboxRelay).dispatchPendingBatch();
      expect(seen.flatMap(e => (e.type === 'approval_request' && e.requestId === opened.id ? [e.status] : []))).toEqual(['pending', 'rejected']);
      expect(seen.map(e => e.type)).not.toContain('fleet_approval');
      await finish(jobId, leaseEpoch, 3);
    } finally {
      unsubscribe();
    }
  });

  it('retired live AC-2: cancelling a running job relays the engine cancellation only', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('engine-live-cancel');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-000000e2') }] }] });
    const [opened] = await requestsOf(jobId);
    await app.get(OutboxRelay).dispatchPendingBatch();
    const seen: LiveEvent[] = [];
    const unsubscribe = app.get(ProjectEventBus).subscribe(world.projectId, event => seen.push(event));
    try {
      // The runner reports CANCELLED after the server requests cancellation, taking RUNNING -> CANCELLED.
      await request(server).post(`/api/projects/web/fleet/jobs/${jobId}/cancel`).set(auth(world.tokens.dev)).expect(200);
      await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 3, type: 'state', payload: { to: 'CANCELLED' } }] }] });
      expect((await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).state).toBe('CANCELLED');
      await app.get(OutboxRelay).dispatchPendingBatch();
      expect(seen).toContainEqual(expect.objectContaining({ type: 'approval_request', requestId: opened.id, status: 'cancelled' }));
      expect(seen.map(e => e.type)).not.toContain('fleet_approval');
    } finally {
      unsubscribe();
    }
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('a runner without the relay: a pinned escalate dispatch is 422, an unpinned one waits QUEUED (D270)', async () => {
    await disableRelay();   // this case states the capability it needs: online with FLEET_CAPS and no relay
    const pinned = await dispatch({ feature: 'pinned', bashMode: 'escalate', pinnedRunnerId: runner.runnerId }, 422);
    expect(JSON.stringify(pinned.body)).toContain('approvals_relay');
    const jobId = data<{ job: { id: string } }>(await dispatch({ feature: 'waits', bashMode: 'gated' })).job.id;
    expect((await sync({ freeSlots: 1 })).commands.some((c) => c.jobId === jobId)).toBe(false);   // a free slot, still no ASSIGN
    expect((await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).state).toBe('QUEUED');
    await request(server).post(`/api/projects/web/fleet/jobs/${jobId}/cancel`).set(auth(world.tokens.dev)).expect(200);
  });

  it('AC-1: a relayed ask opens one engine request for the job requester and one link', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('open');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-0000000a') }] }] });

    const [link] = await linksOf(jobId);
    const [opened] = await requestsOf(jobId);
    expect(link).toMatchObject({ kind: 'bash', jobId, leaseEpoch, naxAskId: 'ask-0000000a', projectId: world.projectId, resolvedBy: null });
    expect(opened).toMatchObject({
      id: link.requestId, permissionKey: 'fleet.job.shell.escalate', status: 'pending',
      actorType: 'SYSTEM', actorId: 'runner', origin: 'runner',
      onBehalfOfType: 'USER', onBehalfOfId: world.ids.dev, projectId: world.projectId,
    });
    // The relayed payload is the ask's own input: nax's text, never the job's.
    expect((opened.input as Record<string, unknown>)['payload']).toMatchObject({ command: 'bun run test', storyId: 'US-001' });

    await finish(jobId, leaseEpoch, 3);
  });

  it('AC-2: approvalTimeoutSec 60 with the deadline 10 minutes away expires the request 60s after the relay', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('cap-timeout', { approvalTimeoutSec: 60 });
    const before = Date.now();
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-0000000b', 600_000) }] }] });
    const after = Date.now();

    const [request] = await requestsOf(jobId);
    expect(request!.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 60_000);
    expect(request!.expiresAt.getTime()).toBeLessThanOrEqual(after + 60_000);

    await finish(jobId, leaseEpoch, 3);
  });

  it('AC-3: approvalTimeoutSec 600 with the deadline 30s away expires the request at the deadline', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('cap-deadline', { approvalTimeoutSec: 600 });
    const deadlineAt = new Date(Date.now() + 30_000).toISOString();
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-0000000c', 0, { deadlineAt }) }] }] });

    const [request] = await requestsOf(jobId);
    expect(request!.expiresAt.toISOString()).toBe(deadlineAt);

    await finish(jobId, leaseEpoch, 3);
  });

  it('AC-4: a second sync re-reporting the same ask leaves one request and one link', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('idem');
    const event = { seq: 2, type: 'approval_request' as const, payload: ask('ask-0000000d') };
    await sync({ jobs: [{ jobId, leaseEpoch, events: [event] }] });
    await sync({ jobs: [{ jobId, leaseEpoch, events: [event] }] });
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ ...event, seq: 3 }] }] });

    expect(await linksOf(jobId)).toHaveLength(1);
    expect(await requestsOf(jobId)).toHaveLength(1);
    // One open audit entry: the re-reported ask is the same ask, not a second open.
    const [link] = await linksOf(jobId);
    expect(await auditRows(link!.requestId, 'bash ask')).toMatchObject([{ summary: 'bash ask opened, pending' }]);

    await finish(jobId, leaseEpoch, 4);
  });

  it('AC-5: an ask relayed for a job in raw bash mode creates no request and audits "bash ask not opened: raw mode"', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('raw', { bashMode: 'raw' });
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-0000000e') }] }] });

    expect(await linksOf(jobId)).toHaveLength(0);
    expect(await auditRows(jobId, 'bash ask')).toMatchObject([{ summary: 'bash ask not opened: raw mode', resourceType: 'fleet-job' }]);

    await finish(jobId, leaseEpoch, 3);
  });

  it('AC-6: an ask whose deadline has passed creates no request and audits "bash ask not opened: past deadline"', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('late');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-0000000f', -1_000) }] }] });

    expect(await linksOf(jobId)).toHaveLength(0);
    expect(await auditRows(jobId, 'bash ask')).toMatchObject([{ summary: 'bash ask not opened: past deadline', resourceType: 'fleet-job' }]);

    await finish(jobId, leaseEpoch, 3);
  });

  it('AC-7: an ask reported after the job left RUNNING in the same sync creates no request', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('ending-ask');
    const res = await sync({ jobs: [{ jobId, leaseEpoch, events: [
      { seq: 2, type: 'state', payload: { to: 'UPLOADING' } },
      { seq: 3, type: 'state', payload: { to: 'COMPLETED' } },
      { seq: 4, type: 'approval_request', payload: ask('ask-00000010') },
    ] }] });

    expect(res.jobAcks).toContainEqual({ jobId, ackedSeq: 4 });
    expect(await linksOf(jobId)).toHaveLength(0);
    expect(await auditRows(jobId, 'bash ask')).toMatchObject([{ summary: 'bash ask not opened: job not running', resourceType: 'fleet-job' }]);
    expect((await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).state).toBe('COMPLETED');
  });

  it('AC-8: a policy that resolves the ask to none writes no request and one APPROVAL_ANSWER allow', async () => {
    await enableRelay();
    await withoutApprovalForShell(async () => {
      const { jobId, leaseEpoch } = await startRunning('no-approval');
      await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000011') }] }] });

      expect(await linksOf(jobId)).toHaveLength(0);
      expect(await prisma.approvalRequest.count({ where: { input: { path: ['naxAskId'], equals: 'ask-00000011' } } })).toBe(0);
      const commands = await prisma.fleetCommand.findMany({ where: { jobId, type: 'APPROVAL_ANSWER' } });
      expect(commands).toHaveLength(1);
      expect(commands[0]!.payload).toEqual({ approvalId: null, naxAskId: 'ask-00000011', choice: 'allow' });
      expect(await auditRows(jobId, 'bash ask')).toMatchObject([{ summary: 'bash ask answered allow: no approval needed' }]);

      await finish(jobId, leaseEpoch, 3);
    });
  });

  it('AC-9: with that policy and a truncated command the immediate answer is deny', async () => {
    await enableRelay();
    await withoutApprovalForShell(async () => {
      const { jobId, leaseEpoch } = await startRunning('no-approval-truncated');
      await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000012', 300_000, { commandTruncated: true }) }] }] });

      const commands = await prisma.fleetCommand.findMany({ where: { jobId, type: 'APPROVAL_ANSWER' } });
      expect(commands).toHaveLength(1);
      expect(commands[0]!.payload).toEqual({ approvalId: null, naxAskId: 'ask-00000012', choice: 'deny' });

      await finish(jobId, leaseEpoch, 3);
    });
  });

  it('AC-10: the pending open records approval.requested as the runner, responsible for the job requester', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('activity');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000013') }] }] });
    const [link] = await linksOf(jobId);

    const rows = await activity(jobId, 'approval.requested');
    expect(rows).toMatchObject([{ action: 'approval.requested', entityType: 'approval', entityId: link!.requestId, actorType: 'RUNNER', actorId: runner.runnerId, responsibleUserId: world.ids.dev }]);

    await finish(jobId, leaseEpoch, 3);
  });

  it('US-005 AC-1: the pending open delivers approval.requested, not the retired fleet event', async () => {
    await enableRelay();
    // Only this case needs a subscription: every other relay here would otherwise queue a delivery to an
    // unreachable host, which is noise (and outbox work) the rest of the file does not read.
    const webhook = await prisma.webhook.create({
      data: { projectId: world.projectId, url: 'https://hooks.example.com/koda', secret: 's'.repeat(32), events: JSON.stringify(['fleet.approval.requested', 'fleet.approval.resolved', 'approval.requested', 'approval.resolved']) },
    });
    try {
      const { jobId, leaseEpoch } = await startRunning('webhook');
      await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000014') }] }] });
      const [link] = await linksOf(jobId);

      const deliveries = await prisma.outboxEvent.findMany({
        where: {
          type: 'webhook_delivery',
          AND: [{ payload: { contains: '"event":"approval.requested"' } }, { payload: { contains: '"permissionKey":"fleet.job.shell.escalate"' } }],
        },
      });
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.payload).toContain(`"requestId":"${link!.requestId}"`);
      expect(await prisma.outboxEvent.count({ where: { type: 'webhook_delivery', payload: { contains: '"event":"fleet.approval.requested"' } } })).toBe(0);
      // A8: the webhook never carries the command text.
      expect(deliveries[0]!.payload).not.toContain('bun run test');

      await finish(jobId, leaseEpoch, 3);
    } finally {
      await prisma.webhook.delete({ where: { id: webhook.id } });
    }
  });

  /**
   * Permissions P3 7c US-002 (AC-1): the fleet's own announcement is gone, so a relayed ask reaches the inbox
   * through the approval engine only — one `approval_request` per global admin, never a second `approval_requested`
   * row from the deleted `fleet_approval_requested` path.
   */
  it('US-002 AC-1: a relayed bash ask records no fleet_approval_requested event and notifies every global admin once', async () => {
    await enableRelay();
    const secondAdmin = await prisma.user.create({ data: { email: 'outbox-admin2@koda.test', passwordHash: 'x' } });
    await grantBaseline(prisma, { type: 'USER', id: secondAdmin.id });
    await grantRole(prisma, { type: 'USER', id: secondAdmin.id }, 'admin', null);
    // Only this ask's events should be leased below: earlier cases of this file leave pending rows behind.
    await prisma.outboxEvent.updateMany({ where: { status: { in: ['pending', 'processing'] } }, data: { status: 'published', publishedAt: new Date() } });

    const { jobId, leaseEpoch } = await startRunning('outbox');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000015') }] }] });
    const [link] = await linksOf(jobId);

    // The deleted producer wrote one row of the fleet's own type per fresh ask, keyed by the request id.
    expect(await prisma.outboxEvent.count({ where: { type: 'fleet_approval_requested', eventId: link!.requestId } })).toBe(0);
    const opened = await prisma.outboxEvent.findMany({
      where: { eventId: { startsWith: `${link!.requestId}:` } }, select: { id: true, type: true },
    });
    expect(opened.map((e) => e.type)).toEqual(['approval_request_changed']);

    const relay = app.get(OutboxRelay, { strict: false });
    const settled = () => prisma.outboxEvent.count({ where: { id: { in: opened.map((e) => e.id) }, status: 'published' } });
    for (let pass = 0; pass < 10 && (await settled()) < opened.length; pass += 1) await relay.dispatchPendingBatch();

    for (const adminId of [world.ids.root, secondAdmin.id]) {
      expect(await prisma.notification.findMany({ where: { userId: adminId, sourceId: link!.requestId } })).toEqual([
        expect.objectContaining({
          kind: 'approval_request', sourceType: 'approval_request', link: `/approvals?id=${link!.requestId}`,
          params: { key: 'fleet.job.shell.escalate' },
        }),
      ]);
    }
    // Nothing of the fleet family is left anywhere: not for the admins, not for anyone else.
    expect(await prisma.notification.count({ where: { sourceId: link!.requestId, kind: 'approval_requested' } })).toBe(0);

    await finish(jobId, leaseEpoch, 3);
  });

  /**
   * Permissions P3 7c US-002 (AC-2): rows the deleted producer wrote before this change must drain. No handler is
   * registered for the type any more, so `claimBatch` claims a due row and the relay marks it done — without writing
   * the `approval_requested` notification the deleted subscriber used to deliver for the same ask.
   */
  it('US-002 AC-2: a due legacy fleet_approval_requested row is claimed, marked done, and notifies nobody', async () => {
    // A real pending ask, so the deleted consumer would have had something to deliver for this row.
    const { requestId } = await seedFleetAsk(prisma, {
      kind: 'bash', projectId: world.projectId,
      input: { jobId: 'legacy-job', leaseEpoch: 1, naxAskId: 'ask-legacy01', payload: { command: 'bun run test', commandTruncated: false, options: ['allow', 'deny'] } },
      link: { jobId: 'legacy-job', leaseEpoch: 1, naxAskId: 'ask-legacy01' },
    });
    // The row the deleted `ApprovalCloser.enqueueRequested` wrote: the approval webhook payload, keyed by the request id.
    const legacy = await prisma.outboxEvent.create({
      data: {
        projectId: world.projectId, type: 'fleet_approval_requested', eventId: requestId,
        payload: JSON.stringify({
          approvalId: requestId, type: 'nax_bash_escalate', status: 'pending', decision: null, resolvedBy: null,
          projectId: world.projectId, jobId: 'legacy-job', policyId: null, expiresAt: null,
          path: `/web/fleet/approvals?id=${requestId}`,
        }),
        nextAttemptAt: new Date(Date.now() - 60_000), createdAt: new Date(Date.now() - 60_000),
      },
    });

    // The claim gate that held rows of this type until a consumer registered is gone: a due row is claimed as-is.
    const store = app.get(PrismaOutboxStore, { strict: false });
    const claimed = await store.claimBatch(50, 1, new Date(Date.now() - 1_000), 'legacy-claim');
    expect(claimed.map((r) => r.id)).toContain(legacy.id);

    // Publishing it finds no handler: the relay records success and the row is done. Two attempts: the claim above,
    // whose 1 ms lease has expired, and the relay's own claim (#726).
    await app.get(OutboxRelay, { strict: false }).dispatchPendingBatch();
    expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({ status: 'published', attempts: 2 });
    expect(await prisma.notification.count({ where: { sourceId: requestId } })).toBe(0);
  });

  it('AC-13: a report moving the job to COMPLETED settles its pending ask cancelled/job_ended and stamps the link', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('job-end');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000016') }] }] });
    const [link] = await linksOf(jobId);

    await sync({ jobs: [{ jobId, leaseEpoch, events: [
      { seq: 3, type: 'state', payload: { to: 'UPLOADING' } },
      { seq: 4, type: 'state', payload: { to: 'COMPLETED' } },
    ] }] });

    expect(await requestOf(link!.requestId)).toMatchObject({ status: 'cancelled', result: { closedBy: 'job_ended' } });
    expect((await prisma.fleetApprovalAsk.findUniqueOrThrow({ where: { requestId: link!.requestId } })).resolvedBy).toBe('job_ended');
  });

  it('AC-14: while another transaction holds the ask row, the COMPLETED report commits and the ask stays pending', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('held');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000017') }] }] });
    const [link] = await linksOf(jobId);

    const res = await whileRequestHeld(link!.requestId, () =>
      sync({ jobs: [{ jobId, leaseEpoch, events: [
        { seq: 3, type: 'state', payload: { to: 'UPLOADING' } },
        { seq: 4, type: 'state', payload: { to: 'COMPLETED' } },
      ] }] }));

    expect(res.jobAcks).toContainEqual({ jobId, ackedSeq: 4 });
    expect((await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).state).toBe('COMPLETED');
    expect((await requestOf(link!.requestId)).status).toBe('pending');
    expect((await prisma.fleetApprovalAsk.findUniqueOrThrow({ where: { requestId: link!.requestId } })).resolvedBy).toBeNull();
  });

  it('AC-15: the job-end close records a fleet activity row approval.cancelled', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('job-end-activity');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000018') }] }] });
    const [link] = await linksOf(jobId);

    await sync({ jobs: [{ jobId, leaseEpoch, events: [
      { seq: 3, type: 'state', payload: { to: 'UPLOADING' } },
      { seq: 4, type: 'state', payload: { to: 'COMPLETED' } },
    ] }] });

    expect(await activity(jobId, 'approval.cancelled')).toMatchObject([
      expect.objectContaining({ action: 'approval.cancelled', entityType: 'approval', entityId: link!.requestId, actorType: 'SYSTEM', responsibleUserId: world.ids.dev }),
    ]);
  });

  it('AC-13/AC-15 (F1): the job-end close stays bounded in the transition transaction and the sweeper drains the rest', async () => {
    await enableRelay();
    const total = 205;   // three pages of MAX_PENDING_ASKS_PER_JOB, more than one bounded close settles
    const { jobId, leaseEpoch } = await startRunning('job-end-many');
    // Reported in three reports: a runner batch, not one oversized one.
    for (let first = 0; first < total; first += 35) {
      const events = Array.from({ length: Math.min(35, total - first) }, (_, i) => ({
        seq: first + i + 2,
        type: 'approval_request' as const,
        payload: ask(`ask-${(0x10000 + first + i).toString(16)}`),
      }));
      await sync({ jobs: [{ jobId, leaseEpoch, events }] });
    }
    const links = await linksOf(jobId);
    expect(links).toHaveLength(total);
    const settledCount = () => prisma.approvalRequest.count({
      where: { id: { in: links.map((l) => l.requestId) }, status: 'cancelled' },
    });

    const res = await sync({ jobs: [{ jobId, leaseEpoch, events: [
      { seq: total + 2, type: 'state', payload: { to: 'UPLOADING' } },
      { seq: total + 3, type: 'state', payload: { to: 'COMPLETED' } },
    ] }] });

    // The transition committed (no interactive-transaction timeout) and settled only its bounded share of asks.
    expect(res.jobAcks).toContainEqual({ jobId, ackedSeq: total + 3 });
    expect((await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).state).toBe('COMPLETED');
    expect(await settledCount()).toBe(MAX_ASKS_CLOSED_PER_CALL);

    // The durable continuation finishes the job, in its own transactions, without another runner report.
    const sweeper = app.get(ApprovalJobEndSweeper, { strict: false });
    for (let tick = 0; tick < 5 && (await settledCount()) < total; tick += 1) await sweeper.tick(new Date());

    expect(await settledCount()).toBe(total);
    const settled = await prisma.approvalRequest.findMany({ where: { id: { in: links.map((l) => l.requestId) } } });
    expect(settled.filter((r) => (r.result as { closedBy?: string } | null)?.closedBy === 'job_ended')).toHaveLength(total);
    expect(await prisma.fleetApprovalAsk.count({ where: { jobId, resolvedBy: 'job_ended' } })).toBe(total);
    expect(await prisma.fleetActivity.count({ where: { jobId, action: 'approval.cancelled' } })).toBe(total);
  }, 120_000);

  it('a developer allows the ask on the engine: APPROVAL_ANSWER is delivered and the ack is accepted', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('loop');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000019') }] }] });
    const [link] = await linksOf(jobId);

    // A viewer holds no decide key for this ask, so the engine route does not even show it to them (404, never 403).
    await decide(link!.requestId, world.tokens.viewer).expect(404);
    await decide(link!.requestId, world.tokens.dev).expect(200);
    await decide(link!.requestId, world.tokens.dev).expect(409);

    const answer = (await sync()).commands.find((c) => c.type === 'APPROVAL_ANSWER' && c.jobId === jobId);
    expect(answer?.payload).toEqual({ approvalId: link!.requestId, naxAskId: 'ask-00000019', choice: 'allow' });
    const ackedAt = new Date();
    await sync({ commandAcks: [{ commandId: answer!.commandId, leaseEpoch, result: 'ok' }] });
    expect((await requestOf(link!.requestId)).status).toBe('executed');
    expect((await prisma.fleetApprovalAsk.findUniqueOrThrow({ where: { requestId: link!.requestId } })).outcome)
      .toEqual({ delivery: { result: 'ok', detail: null, at: expect.any(String) } });
    const delivery = (await prisma.fleetApprovalAsk.findUniqueOrThrow({ where: { requestId: link!.requestId } })).outcome as { delivery: { at: string } };
    expect(new Date(delivery.delivery.at).getTime()).toBeGreaterThanOrEqual(ackedAt.getTime());
    expect(new Date(delivery.delivery.at).getTime()).toBeLessThanOrEqual(Date.now());

    await finish(jobId, leaseEpoch, 3);
  });

  /**
   * Permissions P3 US-012 AC-1 (regression pin): the deletion of `FleetApproval` must leave the whole fleet loop
   * intact — relay opens the ask, the engine's decide route allows it, the runner acks the answer, and the engine GET
   * reports the request and the stored delivery. Since US-008 the pin reads the engine routes, which are the only
   * ones left once the fleet adapters go.
   */
  it('US-012 AC-1: a relayed ask allowed on the engine route and acked ok reads back approved with delivery ok', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('fleet-pin');
    // A nax ask id of its own: US-011 AC-14 relays `ask-0000001b` on its own job (fix round 1).
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-00000020') }] }] });
    const [link] = await linksOf(jobId);

    const decided = data<{ id: string; status: string; decisions: Array<{ decision: string }> }>(await request(server)
      .post(`/api/approvals/${link!.requestId}/decisions`)
      .set(auth(world.tokens.dev)).send({ decision: 'approve', params: { choice: 'allow' } }).expect(200));
    expect(decided).toEqual(expect.objectContaining({ id: link!.requestId, status: 'executed' }));
    expect(decided.decisions).toEqual([expect.objectContaining({ decision: 'approve' })]);

    const answer = (await sync()).commands.find((c) => c.type === 'APPROVAL_ANSWER' && c.jobId === jobId);
    expect(answer?.payload).toEqual({ approvalId: link!.requestId, naxAskId: 'ask-00000020', choice: 'allow' });
    await sync({ commandAcks: [{ commandId: answer!.commandId, leaseEpoch, result: 'ok' }] });

    // US-008: the engine's detail route carries the ask's enrichment in `details`.
    const read = data<{ status: string; details: { resolvedBy: string | null; outcome: { delivery: { result: string } } } }>(await request(server)
      .get(`/api/approvals/${link!.requestId}`).set(auth(world.tokens.dev)).expect(200));
    expect(read.status).toBe('executed');
    expect(read.details.outcome.delivery.result).toBe('ok');

    await finish(jobId, leaseEpoch, 3);
  });

  it('an unanswered ask expires through the engine sweeper; a decide after it is 409 and leaves it expired', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('expiry');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-0000001a', 2_000) }] }] });
    const [link] = await linksOf(jobId);

    const result = await app.get(ApprovalRequestExpirySweeper, { strict: false }).tick(new Date(Date.now() + 5_000));

    expect(result.expired).toBeGreaterThanOrEqual(1);
    expect(await requestOf(link!.requestId)).toMatchObject({ status: 'expired' });
    await decide(link!.requestId, world.tokens.dev).expect(409);
    expect((await requestOf(link!.requestId)).status).toBe('expired');

    await finish(jobId, leaseEpoch, 3);
  });

  /**
   * Permissions P3 US-011 (AC-14): the relayed ask reaches every global admin through the approval engine, and the
   * *relay* — not a hand-picked event — carries the ask's `approval_request_changed`. Permissions P3 7c US-002: the
   * fleet's own announcement is deleted, so that engine event is the only one of the ask and an admin holds exactly
   * one notification for it, of kind `approval_request`.
   *
   * The earlier cases of this file never run the relay, so their pending events are marked published first: the batch
   * this test leases then holds only the ask's own event (a stale webhook delivery would otherwise retry here).
   */
  it('US-011 AC-14: the outbox relay tells every global admin once, through the approval engine only', async () => {
    await enableRelay();
    const secondAdmin = await prisma.user.create({ data: { email: 'relay-admin2@koda.test', passwordHash: 'x' } });
    await grantBaseline(prisma, { type: 'USER', id: secondAdmin.id });
    await grantRole(prisma, { type: 'USER', id: secondAdmin.id }, 'admin', null);

    // Persisted role bindings exercise project-scoped candidate and action-key resolution.
    const recipients = await Promise.all(['both', 'approver-only', 'foreign-project'].map((name) =>
      prisma.user.create({ data: { email: `relay-${name}@koda.test`, passwordHash: 'x' } })));
    const [both, approverOnly, foreignProject] = recipients;
    const actionRole = await prisma.role.create({
      data: { key: 'relay-shell-asker', name: 'Relay shell asker', scope: 'PROJECT', permissions: ['fleet.job.shell.escalate'] },
    });
    for (const recipient of recipients) await grantBaseline(prisma, { type: 'USER', id: recipient.id });
    await grantRole(prisma, { type: 'USER', id: both.id }, 'reviewer', world.projectId);
    await grantRole(prisma, { type: 'USER', id: both.id }, actionRole.key, world.projectId);
    await grantRole(prisma, { type: 'USER', id: approverOnly.id }, 'reviewer', world.projectId);
    await grantRole(prisma, { type: 'USER', id: foreignProject.id }, 'reviewer', world.opsProjectId);
    await grantRole(prisma, { type: 'USER', id: foreignProject.id }, actionRole.key, world.opsProjectId);
    await prisma.outboxEvent.updateMany({ where: { status: { in: ['pending', 'processing'] } }, data: { status: 'published', publishedAt: new Date() } });

    const { jobId, leaseEpoch } = await startRunning('notify');
    await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: ask('ask-0000001b') }] }] });
    const [link] = await linksOf(jobId);

    // The only event of this ask is the engine's change, keyed `<requestId>:<status>`; US-002 deleted the fleet's
    // own announcement, which was keyed by the bare request id.
    const events = await prisma.outboxEvent.findMany({
      where: { OR: [{ eventId: link!.requestId }, { eventId: { startsWith: `${link!.requestId}:` } }] },
      select: { id: true, type: true },
    });
    expect(events.map((e) => e.type)).toEqual(['approval_request_changed']);

    // The real relay: it leases pending rows and runs every registered handler for them.
    const relay = app.get(OutboxRelay, { strict: false });
    const settled = async () => prisma.outboxEvent.count({ where: { id: { in: events.map((e) => e.id) }, status: { in: ['published', 'dead'] } } });
    for (let pass = 0; pass < 10 && (await settled()) < events.length; pass += 1) await relay.dispatchPendingBatch();
    expect(await prisma.outboxEvent.findMany({ where: { id: { in: events.map((e) => e.id) } }, select: { status: true } }))
      .toEqual([{ status: 'published' }]);

    for (const adminId of [world.ids.root, secondAdmin.id]) {
      // One notification per eligible admin, from the engine: the fleet family's second row is gone with US-002.
      expect(await prisma.notification.findMany({ where: { userId: adminId, sourceId: link!.requestId } })).toEqual([
        expect.objectContaining({
          kind: 'approval_request', sourceType: 'approval_request', link: `/approvals?id=${link!.requestId}`,
          params: { key: 'fleet.job.shell.escalate' },
        }),
      ]);
    }
    // AC-3: a persisted project Approver plus an action grant receives the engine notification.
    expect(await prisma.notification.findMany({ where: { userId: both.id, sourceId: link!.requestId, kind: 'approval_request' } })).toEqual([
      expect.objectContaining({ link: `/approvals?id=${link!.requestId}`, params: { key: 'fleet.job.shell.escalate' } }),
    ]);
    // AC-4: an Approver without the action key is not eligible.
    expect(await prisma.notification.count({ where: { userId: approverOnly.id, sourceId: link!.requestId, kind: 'approval_request' } })).toBe(0);
    // AC-6: both keys bound only in project B cannot decide or receive a project A ask.
    expect(await prisma.notification.count({ where: { userId: foreignProject.id, sourceId: link!.requestId, kind: 'approval_request' } })).toBe(0);
    // AC-5: fleet asks notify deciders, not the requester, who holds only the scoped developer grant.
    expect(await prisma.notification.count({ where: { userId: world.ids.dev, sourceId: link!.requestId, kind: 'approval_request' } })).toBe(0);

    await finish(jobId, leaseEpoch, 3);
  });

  it('a malformed ask is a rejected event, not a sync failure (D269)', async () => {
    await enableRelay();
    const { jobId, leaseEpoch } = await startRunning('malformed');
    const res = await sync({ jobs: [{ jobId, leaseEpoch, events: [{ seq: 2, type: 'approval_request', payload: { ...ask('ask-00000010'), options: [] } }] }] });
    expect(res.jobAcks).toContainEqual({ jobId, ackedSeq: 2 });
    expect(await linksOf(jobId)).toHaveLength(0);
    await finish(jobId, leaseEpoch, 3);
  });

  it('a v1 sync is still accepted (deploy order: server first)', async () => {
    await sync({ protocolVersion: 1 });
  });
});
