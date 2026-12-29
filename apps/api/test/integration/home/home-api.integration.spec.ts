import { canRunDbTests } from '../../helpers/test-environment';
import { randomUUID } from 'node:crypto';
/**
 * UX redesign slice 2 — GET /home (PG): cross-project scoping, needs-you contents, agent 403.
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/home/home-api.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedFleetAsk } from '../../helpers/fleet-ask-fixtures';
import { expectBindingOnlyFixtures, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';
import { HOME_LIMITS } from '../../../src/home/home.types';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface HomeSnapshot {
  generatedAt: string;
  needsYou: {
    tickets: Array<{ id: string; ref: string; projectSlug: string; status: string }>;
    ticketsTotal: number;
    approvals: Array<{ id: string; permissionKey: string; type: string | null; projectId: string | null; projectSlug: string | null; jobId: string | null; requestedAt: string }>;
    approvalsTotal: number;
    jobs: Array<{ id: string; state: string; reason: string; pendingApprovals: number; threadTitle: string | null; canDismiss: boolean }>;
    jobsTotal: number;
    missions: Array<{ id: string; projectId: string; projectSlug: string; name: string; state: 'RUNNING' | 'PAUSED'; reason: string | null; detail: string | null; openItems: number }>;
    missionsTotal: number;
  };
  projects: Array<{ id: string; slug: string; openTickets: number; attentionJobs: number }>;
  activity: Array<{ eventType: string; projectSlug: string; action: string; actorName: string | null; ticketRef: string | null; ticketTitle: string | null; ticketDeleted: boolean }>;
}

describeIntegration('home dashboard API (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let webId: string;
  let opsId: string;
  let ticketNo = 0;
  /** The two engine requests the needs-you section lists (permissions P3 US-011). */
  let bashAsk: { requestId: string };
  let budgetAsk: { requestId: string };
  let budgetAskWithoutDelegate: { requestId: string };
  let opsBashAsk: { requestId: string };

  const seedAgentCreate = (projectId: string) => prisma.approvalRequest.create({
    data: {
      permissionKey: 'agent.create', projectId, actorType: 'AGENT', actorId: 'agent-create-actor', origin: 'rest',
      correlationId: randomUUID(), input: {}, inputHash: randomUUID(), requiredMode: 'human',
      onTimeout: 'reject', approverMustHoldAction: true, requireDistinctApprover: false,
      expiresAt: new Date(Date.now() + 60_000),
    },
    select: { id: true },
  });

  const auth = (who: keyof FleetHttpWorld['tokens']) => ({ Authorization: `Bearer ${world.tokens[who]}` });
  const home = async (who: keyof FleetHttpWorld['tokens']) =>
    data<HomeSnapshot>(await request(server).get('/api/home').set(auth(who)).expect(200));

  const ticket = (projectId: string, over: Partial<Prisma.TicketUncheckedCreateInput> = {}) =>
    prisma.ticket.create({
      data: { projectId, number: ++ticketNo, type: 'BUG', title: `t${ticketNo}`, ...over },
    });

  const job = (projectId: string, repoId: string, over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) =>
    prisma.fleetJob.create({
      data: {
        projectId, repoId, ref: 'main', command: 'RUN', profiles: ['fast'], maxCostUsd: new Prisma.Decimal(2),
        selectorLabels: [], requestedById: world.ids.root, feature: 'f', ...over,
      },
    });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    webId = world.projectId;
    opsId = world.opsProjectId;

    // Tickets: two open in web assigned to dev, one closed, one open in ops (dev is not a member).
    await ticket(webId, { status: 'IN_PROGRESS', priority: 'HIGH', assignedToUserId: world.ids.dev });
    await ticket(webId, { status: 'CREATED', assignedToUserId: world.ids.dev });
    await ticket(webId, { status: 'CLOSED', assignedToUserId: world.ids.dev });
    await ticket(opsId, { status: 'IN_PROGRESS', assignedToUserId: world.ids.dev });

    // Jobs: a failed one in web, a QUEUED web job blocked by a pending approval, a failed one in ops
    // (root sees it, dev must not), and a failure older than the 7-day window (history, not needs-you).
    const now = new Date();
    await job(webId, world.repoId, { feature: 'failed-recent', state: 'FAILED', finishedAt: new Date(now.getTime() - 3_600_000), stateReason: 'tests_red' });
    // Permissions P3 US-011: `/home` lists the ask of the job's requester, so the blocked job is dev's own.
    const blocked = await job(webId, world.repoId, {
      feature: 'blocked-on-approval', state: 'QUEUED', queuedAt: new Date(now.getTime() - 7_200_000), requestedById: world.ids.dev,
    });
    await job(opsId, world.foreignRepoId, { feature: 'failed-ops', state: 'FAILED', finishedAt: new Date(now.getTime() - 1_800_000) });
    await job(webId, world.repoId, { feature: 'failed-old', state: 'FAILED', finishedAt: new Date(now.getTime() - 8 * 86_400_000) });

    // Permissions P3 US-011: the asks are engine requests with a `FleetApprovalAsk` link. `requestedAt` is the
    // request's `createdAt`, the job comes from the link, and a budget ask may own no project.
    bashAsk = await seedFleetAsk(prisma, {
      kind: 'bash', projectId: webId, createdAt: new Date(now.getTime() - 3_600_000), onBehalfOf: { type: 'USER', id: world.ids.dev },
      input: { jobId: blocked.id, leaseEpoch: 1, naxAskId: 'ask-home-bash', payload: { command: 'bun run test', commandTruncated: false, options: ['allow'] } },
      link: { jobId: blocked.id, leaseEpoch: 1, naxAskId: 'ask-home-bash' },
    });
    budgetAsk = await seedFleetAsk(prisma, {
      kind: 'budget', projectId: null, createdAt: new Date(now.getTime() - 1_800_000),
      input: {
        policyId: 'policy-home', scopeType: 'global', scopeId: null, windowKind: 'day',
        windowStart: new Date(now.getTime() - 86_400_000).toISOString(), spentUsd: '10.5', amountUsd: '20',
        requestedAt: new Date(now.getTime() - 1_800_000).toISOString(),
      },
      link: { budgetPolicyId: 'policy-home' },
    });
    budgetAskWithoutDelegate = await seedFleetAsk(prisma, {
      kind: 'budget', projectId: webId, createdAt: new Date(now.getTime() - 900_000),
      input: { policyId: 'policy-home-web', scopeType: 'project', scopeId: webId, windowKind: 'day',
        windowStart: now.toISOString(), spentUsd: '1', amountUsd: '2', requestedAt: now.toISOString() },
      link: { budgetPolicyId: 'policy-home-web' },
    });
    opsBashAsk = await seedFleetAsk(prisma, {
      kind: 'bash', projectId: opsId, createdAt: new Date(now.getTime() - 600_000),
      input: { jobId: 'ops-job', leaseEpoch: 1, naxAskId: 'ask-home-ops', payload: {} },
      link: { jobId: 'ops-job', leaseEpoch: 1, naxAskId: 'ask-home-ops' },
    });

    // Activity across the three timeline tables, plus one event in ops.
    await prisma.ticketEvent.create({ data: { projectId: webId, action: 'STATUS_CHANGE', actorId: world.ids.dev, actorType: 'user', source: 'api' } });
    await prisma.agentEvent.create({ data: { projectId: webId, agentId: 'agent-x', action: 'CODE_INDEXED', actorId: 'agent-x', source: 'internal' } });
    await prisma.decisionEvent.create({ data: { projectId: webId, agentId: 'agent-x', action: 'decided', decision: 'decided', source: 'internal' } });
    await prisma.ticketEvent.create({ data: { projectId: opsId, action: 'CREATED', actorId: world.ids.root, actorType: 'user', source: 'api' } });

    // A soft-deleted project never shows, whatever its grants say.
    const gone = await prisma.project.create({
      data: { name: 'gone', slug: 'gone', key: 'GONE', deletedAt: new Date() },
    });
    // Permissions P1 US-004: the project grant is a role binding, not a legacy membership row.
    await grantRole(prisma, { type: 'USER', id: world.ids.dev }, 'project-admin', gone.id);
    await ticket(gone.id, { status: 'IN_PROGRESS', assignedToUserId: world.ids.dev });
  });

  afterAll(async () => {
    await app.close();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('fixtures grant through bindings only', async () => {
    await expectBindingOnlyFixtures(prisma, [
      { type: 'USER', id: world.ids.root },
      { type: 'USER', id: world.ids.dev },
      { type: 'USER', id: world.ids.viewer },
      { type: 'USER', id: world.ids.outsider },
    ]);
  });

  it('AC-2: an Approver for web sees web asks and excludes project ops', async () => {
    await grantRole(prisma, { type: 'USER', id: world.ids.viewer }, 'approver', webId);
    await app.get(PermissionCache).invalidate();
    const v = await home('viewer');
    expect(v.needsYou.approvals.map((a) => a.projectId)).toEqual([webId, webId]);
    expect(v.needsYou.approvals.some((a) => a.id === opsBashAsk.requestId)).toBe(false);
  });

  it('scopes a member to their projects: web only, with web-only needs-you', async () => {
    const v = await home('dev');
    expect(v.projects.map((p) => [p.slug, p.openTickets, p.attentionJobs])).toEqual([['web', 2, 2]]);
    expect(v.needsYou.tickets.map((t) => t.status).sort()).toEqual(['CREATED', 'IN_PROGRESS']);
    expect(v.needsYou.ticketsTotal).toBe(2);
    expect(v.needsYou.approvals).toHaveLength(1); // only the bash ask; asks without onBehalfOf are not theirs
    expect(v.needsYou.approvalsTotal).toBe(1);
    expect(v.needsYou.approvals.some((a) => a.id === budgetAskWithoutDelegate.requestId)).toBe(false);
    expect(v.needsYou.approvals.some((a) => a.id === opsBashAsk.requestId)).toBe(false);
    expect(v.needsYou.jobs.map((j) => [j.reason, j.state]).sort()).toEqual([['blocked', 'QUEUED'], ['failed', 'FAILED']]);
    expect(v.needsYou.jobs.find((j) => j.reason === 'failed')?.canDismiss).toBe(true);
    expect(v.needsYou.jobs.find((j) => j.reason === 'blocked')?.canDismiss).toBe(false);
    expect(v.needsYou.jobsTotal).toBe(2); // ops failure and the 8-day-old failure are out of scope
    expect(v.activity.every((e) => e.projectSlug === 'web')).toBe(true);
    expect(v.activity.map((e) => e.eventType).sort()).toEqual(['agent_event', 'decision_event', 'ticket_event']);
  });

  it('US-007 AC-6: a project viewer cannot dismiss the failed home row', async () => {
    const v = await home('viewer');
    expect(v.needsYou.jobs.find((j) => j.reason === 'failed')?.canDismiss).toBe(false);
  });

  it("US-011 AC-9: the job requester's home lists the pending ask with its request id and the link's job", async () => {
    const v = await home('dev');

    expect(v.needsYou.approvals).toEqual([
      expect.objectContaining({
        id: bashAsk.requestId, type: 'nax_bash_escalate', projectSlug: 'web',
        jobId: v.needsYou.jobs.find((j) => j.reason === 'blocked')?.id,
      }),
    ]);
    // The ask is the blocked job's, so the row it blocks carries the count.
    expect(v.needsYou.jobs.find((j) => j.reason === 'blocked')?.pendingApprovals).toBe(1);
  });

  it('AC-1: global admin home labels non-fleet and fleet requests and matches approvals list IDs', async () => {
    const agentRequest = await seedAgentCreate(webId);
    try {
      const v = await home('root');
      const agentRow = v.needsYou.approvals.find((a) => a.id === agentRequest.id);
      const bashRow = v.needsYou.approvals.find((a) => a.id === bashAsk.requestId);
      expect(agentRow).toMatchObject({ type: null, permissionKey: 'agent.create' });
      expect(bashRow).toMatchObject({ type: 'nax_bash_escalate', permissionKey: 'fleet.job.shell.escalate', jobId: expect.any(String) });
      const listed = data<{ records: Array<{ id: string }> }>(await request(server).get('/api/approvals?status=pending').set(auth('root')).expect(200));
      expect(new Set(v.needsYou.approvals.map((a) => a.id))).toEqual(new Set(listed.records.map((r) => r.id)));
    } finally {
      await prisma.approvalRequest.delete({ where: { id: agentRequest.id } });
    }
  });

  it('gives a global admin every live project plus unscoped approvals', async () => {
    const v = await home('root');
    expect(v.projects.map((p) => p.slug).sort()).toEqual(['ops', 'web']);
    const ops = v.projects.find((p) => p.slug === 'ops');
    // The counts are project-wide: ops holds the one open ticket assigned to dev (a project dev cannot see).
    expect(ops).toMatchObject({ openTickets: 1, attentionJobs: 1 });
    expect(v.needsYou.approvalsTotal).toBe(4); // visible bash and budget asks across both projects plus unscoped budget
    expect(v.needsYou.approvals.find((a) => a.projectSlug === null)).toMatchObject({
      type: 'budget_override_required', permissionKey: 'fleet.budget.override', projectId: null,
    });
    expect(v.needsYou.jobsTotal).toBe(3);
    expect(v.needsYou.jobs.find((j) => j.id === v.needsYou.approvals.find((a) => a.id === bashAsk.requestId)?.jobId))
      .toMatchObject({ reason: 'blocked', pendingApprovals: expect.any(Number) });
    expect(v.needsYou.jobs.find((j) => j.id === v.needsYou.approvals.find((a) => a.id === bashAsk.requestId)?.jobId)?.pendingApprovals).toBeGreaterThanOrEqual(1);
    expect(v.activity.some((e) => e.projectSlug === 'ops')).toBe(true);
  });

  it('US-011 AC-10: the admin approvals count includes the pending budget ask that has no project', async () => {
    const v = await home('root');

    expect(v.needsYou.approvalsTotal).toBe(4);
    expect(v.needsYou.approvals.map((a) => a.id)).toEqual([
      opsBashAsk.requestId, budgetAskWithoutDelegate.requestId, budgetAsk.requestId, bashAsk.requestId,
    ]);
    expect(v.needsYou.approvals.map((a) => a.requestedAt)).toEqual(
      [...v.needsYou.approvals].map((a) => a.requestedAt).sort((a, b) => b.localeCompare(a)),
    );
    expect(v.needsYou.approvals.length).toBeLessThanOrEqual(HOME_LIMITS.approvals);
  });

  it('AC-8: GET /home includes the thread title for a recent failed THREAD job', async () => {
    const thread = await prisma.chatThread.create({
      data: { projectId: webId, title: 'Failed thread title', createdById: world.ids.dev, backend: {}, skills: [] },
    });
    const failed = await job(webId, world.repoId, {
      command: 'THREAD', threadId: thread.id, state: 'FAILED', finishedAt: new Date(), feature: 'failed-thread-title',
    });
    try {
      const snapshot = await home('dev');
      expect(snapshot.needsYou.jobs.find((entry) => entry.id === failed.id)).toMatchObject({ threadTitle: 'Failed thread title', reason: 'failed' });
    } finally {
      await prisma.fleetJob.delete({ where: { id: failed.id } });
      await prisma.chatThread.delete({ where: { id: thread.id } });
    }
  });

  it('AC-9: GET /home includes the thread title for a THREAD job blocked on approval', async () => {
    const thread = await prisma.chatThread.create({
      data: { projectId: webId, title: 'Blocked thread title', createdById: world.ids.dev, backend: {}, skills: [] },
    });
    const blockedThread = await job(webId, world.repoId, {
      command: 'THREAD', threadId: thread.id, state: 'QUEUED', requestedById: world.ids.dev, feature: 'blocked-thread-title',
    });
    const ask = await seedFleetAsk(prisma, {
      kind: 'bash', projectId: webId, createdAt: new Date(), onBehalfOf: { type: 'USER', id: world.ids.dev },
      input: { jobId: blockedThread.id, leaseEpoch: 1, naxAskId: 'ask-home-blocked-thread-title', payload: {} },
      link: { jobId: blockedThread.id, leaseEpoch: 1, naxAskId: 'ask-home-blocked-thread-title' },
    });
    try {
      const snapshot = await home('dev');
      expect(snapshot.needsYou.jobs.find((entry) => entry.id === blockedThread.id)).toMatchObject({
        threadTitle: 'Blocked thread title', reason: 'blocked', pendingApprovals: 1,
      });
    } finally {
      await prisma.approvalRequest.delete({ where: { id: ask.requestId } });
      await prisma.fleetJob.delete({ where: { id: blockedThread.id } });
      await prisma.chatThread.delete({ where: { id: thread.id } });
    }
  });

  it('US-001 AC-1–8: lists eligible missions with open-item counts, reasons, permission scope, cap and ordering', async () => {
    const suffix = randomUUID();
    const missionIds: string[] = [];
    const makeMission = async (label: string, state: string, over: Partial<Prisma.FleetMissionUncheckedCreateInput> = {}) => {
      const name = `${label}-${suffix}`;
      const repo = await prisma.fleetRepo.create({ data: {
        projectId: webId, provider: 'github', owner: 'acme', name, defaultBranch: 'main',
        githubInstallationId: BigInt(77), createdById: world.ids.root,
      } });
      const mission = await prisma.fleetMission.create({ data: {
        projectId: webId, repoId: repo.id, name, branch: `mission/${name}`,  planPath: 'plan.md', model: 'test',
        costCapUsd: new Prisma.Decimal(10), protectedPaths: [], state, createdByType: 'USER', createdById: world.ids.root, ...over,
      } });
      missionIds.push(mission.id);
      const phase = await prisma.fleetMissionPhase.create({ data: { missionId: mission.id, number: 1, attempt: 1 } });
      return {
        mission,
        item: (answer: string | null = null, kind = 'question') => prisma.fleetMissionItem.create({
          data: { missionId: mission.id, phaseId: phase.id, kind, text: `${name}-item`, answer },
        }),
      };
    };
    const pausedBudget = await makeMission('home-paused-budget', 'PAUSED', { stopReason: 'budget', createdAt: new Date('2026-01-01T00:00:00Z') });
    const runningItems = await makeMission('home-running-items', 'RUNNING');
    await runningItems.item(); await runningItems.item(); await runningItems.item('done');
    const pausedDetail = await makeMission('home-paused-detail', 'PAUSED', { stopDetail: 'project budget rule reached', createdAt: new Date('2026-02-01T00:00:00Z') });
    const pausedNoNeed = await makeMission('home-paused-no-need', 'PAUSED');
    const pausedOpen = await makeMission('home-paused-open', 'PAUSED');
    await pausedOpen.item(null, 'needs_person');
    await makeMission('home-running-empty', 'RUNNING');
    await makeMission('home-pending', 'PENDING');
    const stopped = await makeMission('home-stopped-open', 'STOPPED'); await stopped.item();
    const completed = await makeMission('home-completed-open', 'COMPLETED'); await completed.item();
    const capped = await Promise.all(Array.from({ length: 5 }, (_, i) => makeMission(`home-cap-${i}`, 'PAUSED', { stopReason: 'budget' })));
    const snapshot = await home('root');
    expect(snapshot.needsYou.missionsTotal).toBe(9);
    expect(snapshot.needsYou.missions).toHaveLength(8);
    expect(snapshot.needsYou.missions.every((row) => row.projectSlug === 'web')).toBe(true);
    expect(snapshot.needsYou.missions.some((row) => row.id === pausedNoNeed.mission.id)).toBe(false);
    expect(snapshot.needsYou.missions.some((row) => [stopped.mission.id, completed.mission.id].includes(row.id))).toBe(false);
    expect(snapshot.needsYou.missions.map((row) => row.state)).toEqual(Array(8).fill('PAUSED'));
    await prisma.fleetMission.deleteMany({ where: { id: { in: capped.map(({ mission }) => mission.id) } } });
    const uncappedView = await home('root');
    expect(uncappedView.needsYou.missionsTotal).toBe(4);
    expect(uncappedView.needsYou.missions.find((row) => row.id === pausedBudget.mission.id)).toMatchObject({ reason: 'budget', openItems: 0 });
    expect(uncappedView.needsYou.missions.find((row) => row.id === runningItems.mission.id)).toMatchObject({ reason: null, openItems: 2, projectSlug: 'web' });
    expect(uncappedView.needsYou.missions.find((row) => row.id === pausedDetail.mission.id)?.detail).toBe('project budget rule reached');
    expect(uncappedView.needsYou.missions.some((row) => row.id === pausedOpen.mission.id)).toBe(true);
    expect(uncappedView.needsYou.missions.map((row) => row.state)).toEqual(['PAUSED', 'PAUSED', 'PAUSED', 'RUNNING']);
    expect(uncappedView.needsYou.missions.slice(0, 3).map((row) => row.id)).toEqual([
      pausedOpen.mission.id, pausedDetail.mission.id, pausedBudget.mission.id,
    ]);

    const opsRepo = await prisma.fleetRepo.create({ data: {
      projectId: opsId, provider: 'github', owner: 'acme', name: `home-permission-${suffix}`, defaultBranch: 'main',
      githubInstallationId: BigInt(77), createdById: world.ids.root,
    } });
    const opsMission = await prisma.fleetMission.create({ data: {
      projectId: opsId, repoId: opsRepo.id, name: `home-ops-${suffix}`, branch: 'mission/home-ops', planPath: 'plan.md', model: 'test',
      costCapUsd: new Prisma.Decimal(10), protectedPaths: [], state: 'PAUSED', stopReason: 'budget',
      createdByType: 'USER', createdById: world.ids.root,
    } });
    missionIds.push(opsMission.id);
    const limitedRole = await prisma.role.create({ data: {
      key: `home-limited-${suffix}`, name: 'Home limited', scope: 'PROJECT', permissions: ['project.read'],
    } });
    const binding = await prisma.roleBinding.create({ data: {
      principalType: 'USER', principalId: world.ids.dev, roleId: limitedRole.id, projectId: opsId,
      grantedByType: 'USER', grantedById: world.ids.root,
    } });
    await app.get(PermissionCache).invalidate();
    const scoped = await home('dev');
    expect(scoped.needsYou.missionsTotal).toBe(4);
    expect(scoped.needsYou.missions.some((row) => row.id === opsMission.id)).toBe(false);
    expect(scoped.needsYou.missions.every((row) => row.projectSlug === 'web')).toBe(true);
    await prisma.roleBinding.delete({ where: { id: binding.id } });
    await prisma.role.delete({ where: { id: limitedRole.id } });
    await app.get(PermissionCache).invalidate();
    await prisma.fleetMission.deleteMany({ where: { id: { in: missionIds } } });
  });

  it('returns an empty snapshot for a signed-in user with no memberships', async () => {
    const v = await home('outsider');
    expect(v.projects).toEqual([]);
    expect(v.needsYou).toMatchObject({ tickets: [], ticketsTotal: 0, approvals: [], approvalsTotal: 0, jobs: [], jobsTotal: 0 });
    expect(v.activity).toEqual([]);
  });

  const activityTicket = async (actorId: string) => {
    const created = await ticket(webId, { status: 'CLOSED', title: `readable activity ${ticketNo + 1}` });
    const project = await prisma.project.findUniqueOrThrow({ where: { id: webId }, select: { key: true } });
    const event = await prisma.ticketEvent.create({
      data: { projectId: webId, ticketId: created.id, action: 'TICKET_CREATED', actorType: 'user', actorId, source: 'api' },
      select: { id: true },
    });
    return { created, eventId: event.id, ref: `${project.key}-${created.number}` };
  };

  const cleanupActivityTicket = async (eventId: string, ticketId: string) => {
    await prisma.ticketEvent.delete({ where: { id: eventId } });
    await prisma.ticket.delete({ where: { id: ticketId } });
  };

  it('AC-9: home activity includes ticket and actor labels', async () => {
    const created = await activityTicket(world.ids.dev);
    try {
      const row = (await home('dev')).activity.find((activity) => activity.ticketTitle === created.created.title);
      expect(row).toMatchObject({ ticketRef: created.ref, ticketTitle: created.created.title, actorName: 'dev' });
    } finally {
      await cleanupActivityTicket(created.eventId, created.created.id);
    }
  });

  it('AC-7: GET /home marks soft-deleted ticket activity and retains its ref', async () => {
    const created = await activityTicket(world.ids.dev);
    try {
      await prisma.ticket.update({ where: { id: created.created.id }, data: { deletedAt: new Date() } });
      const row = (await home('dev')).activity.find((activity) => activity.ticketTitle === created.created.title);
      expect(row).toMatchObject({ ticketDeleted: true, ticketRef: created.ref, ticketTitle: created.created.title });
    } finally {
      await cleanupActivityTicket(created.eventId, created.created.id);
    }
  });

  it('AC-11: home activity uses a null actor label for an unknown principal', async () => {
    const created = await activityTicket(`unknown-${randomUUID()}`);
    try {
      const row = (await home('dev')).activity.find((activity) => activity.ticketTitle === created.created.title);
      expect(row).toMatchObject({ ticketRef: created.ref, ticketTitle: created.created.title, actorName: null });
    } finally {
      await cleanupActivityTicket(created.eventId, created.created.id);
    }
  });

  it('AC-1: home attentionJobs excludes a failure superseded by a completed attempt', async () => {
    const feature = `home-resolved-count-${randomUUID()}`;
    const failed = await job(webId, world.repoId, { feature, state: 'FAILED', finishedAt: new Date() });
    const completed = await job(webId, world.repoId, { feature, state: 'COMPLETED', finishedAt: new Date(Date.now() + 1_000) });
    try {
      expect((await home('dev')).projects.find((project) => project.id === webId)?.attentionJobs).toBe(2);
    } finally {
      await prisma.fleetJob.deleteMany({ where: { id: { in: [failed.id, completed.id] } } });
    }
  });

  it('AC-2: home jobsTotal excludes a failure superseded by a completed attempt', async () => {
    const feature = `home-resolved-total-${randomUUID()}`;
    const failed = await job(webId, world.repoId, { feature, state: 'FAILED', finishedAt: new Date() });
    const completed = await job(webId, world.repoId, { feature, state: 'COMPLETED', finishedAt: new Date(Date.now() + 1_000) });
    try {
      expect((await home('dev')).needsYou.jobsTotal).toBe(2);
    } finally {
      await prisma.fleetJob.deleteMany({ where: { id: { in: [failed.id, completed.id] } } });
    }
  });

  it('AC-3: home jobs list excludes a failure superseded by a completed attempt', async () => {
    const feature = `home-resolved-list-${randomUUID()}`;
    const failed = await job(webId, world.repoId, { feature, state: 'FAILED', finishedAt: new Date() });
    const completed = await job(webId, world.repoId, { feature, state: 'COMPLETED', finishedAt: new Date(Date.now() + 1_000) });
    try {
      expect((await home('dev')).needsYou.jobs.some((row) => row.id === failed.id)).toBe(false);
    } finally {
      await prisma.fleetJob.deleteMany({ where: { id: { in: [failed.id, completed.id] } } });
    }
  });

  it('AC-7: home counts both an unresolved failure and a job with a pending approval', async () => {
    const feature = `home-pending-count-${randomUUID()}`;
    const failed = await job(webId, world.repoId, { feature: `${feature}-failed`, state: 'FAILED', finishedAt: new Date() });
    const blocked = await job(webId, world.repoId, { feature: `${feature}-blocked`, state: 'QUEUED', requestedById: world.ids.dev });
    const superseded = await job(webId, world.repoId, { feature: `${feature}-superseded`, state: 'FAILED', finishedAt: new Date() });
    const completion = await job(webId, world.repoId, { feature: `${feature}-superseded`, state: 'COMPLETED', finishedAt: new Date(Date.now() + 1_000) });
    const ask = await seedFleetAsk(prisma, {
      kind: 'bash', projectId: webId, onBehalfOf: { type: 'USER', id: world.ids.dev },
      input: { jobId: blocked.id, leaseEpoch: 1, naxAskId: feature, payload: {} },
      link: { jobId: blocked.id, leaseEpoch: 1, naxAskId: feature },
    });
    try {
      expect((await home('dev')).projects.find((project) => project.id === webId)?.attentionJobs).toBe(4);
    } finally {
      await prisma.approvalRequest.delete({ where: { id: ask.requestId } });
      await prisma.fleetJob.deleteMany({ where: { id: { in: [failed.id, blocked.id, superseded.id, completion.id] } } });
    }
  });

  it('403s an agent key', async () => {
    const agentKey = (await import('../../helpers/fleet-fixtures')).seedFleetHttpAgent;
    const agent = await agentKey(server, world.tokens.root);
    await request(server).get('/api/home').set({ Authorization: `Bearer ${agent.apiKey}` }).expect(403);
  });
});
