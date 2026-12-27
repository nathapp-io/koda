import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import type { PhaseAssign } from '../../../../src/fleet/common/phase-jobs';
import type { AssignPayload, FleetCommandOut, SyncRequest, SyncResponse } from '../../../../src/fleet/common/protocol';
import { FleetApprovalAskStore } from '../../../../src/fleet/approvals/fleet-approval-ask.store';
import { budgetReason } from '../../../../src/fleet/budgets/budget-rules';
import { DuplicatePhaseJobError } from '../../../../src/fleet/jobs/domain/fleet-job.domain';
import { FleetJobsService } from '../../../../src/fleet/jobs/fleet-jobs.service';
import { fixtureDb, withTestActor } from '../../../helpers/action-context';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('fleet PHASE job dispatch and result sync (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };

  const input: PhaseAssign = {
    branch: 'mission/demo', missionName: 'demo', number: 1, task: 'Do the next step', model: 'deepseek/model',
    timeoutSec: 3600, protectedPaths: ['.github/workflows/**'],
  };
  const sync = async (over: Partial<SyncRequest> = {}) =>
    data<SyncResponse>(await request(server).post('/api/fleet/runner/sync')
      .set({ Authorization: `Bearer ${runner.apiKey}` }).send(syncBody(over)).expect(200));
  const asDev = <T>(fn: () => Promise<T>) => withTestActor({ type: 'USER', id: world.ids.dev }, fn);
  const dispatch = (feature: string, phaseId: string) => asDev(() => app.get(FleetJobsService).dispatch(
    world.ids.dev, world.projectId,
    { repoId: world.repoId, command: 'PHASE', feature, maxCostUsd: 5 },
    { phase: { missionId: 'mission-1', phaseId, input } },
  ));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'phase-runner', { capabilities: { ...FLEET_CAPS, missions: true } });
  }, 120_000);

  afterAll(async () => {
    await app?.close();
  });

  it('refuses PHASE on the public dispatch route', async () => {
    await request(server).post('/api/projects/web/fleet/jobs').set({ Authorization: `Bearer ${world.tokens.dev}` })
      .send({ repoId: world.repoId, command: 'PHASE', feature: 'public-phase', maxCostUsd: 5 }).expect(400);
    expect(await prisma.fleetJob.count({ where: { feature: 'public-phase' } })).toBe(0);
  });

  it('dispatches, assigns, and stores the reported result; a result over its limits is dropped alone', async () => {
    const dispatched = await dispatch('mission-demo', 'phase-1');
    expect(dispatched.placement).toEqual(expect.objectContaining({ assigned: true, runnerId: runner.runnerId }));
    const jobId = dispatched.job.id;
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).toEqual(expect.objectContaining({
      command: 'PHASE', ref: 'mission/demo', missionId: 'mission-1', missionPhaseId: 'phase-1', phaseInput: input, phaseResult: null,
    }));

    const assigned = await sync({ freeSlots: 1 });
    const command = assigned.commands.find((c) => c.type === 'ASSIGN' && c.jobId === jobId) as FleetCommandOut;
    expect((command.payload as AssignPayload).phase).toEqual(input);
    expect(command.payload).not.toHaveProperty('agent');

    const { commandId, leaseEpoch } = command;
    const result = {
      outcome: 'green', gates: [{ name: 'test', status: 'passed' }], violations: [], progressed: true,
      output: 'Done', costUsd: '0.0100',
    };
    const first = await sync({
      commandAcks: [{ commandId, leaseEpoch, result: 'ok' }],
      jobs: [{ jobId, leaseEpoch, events: [
        { seq: 1, type: 'state', payload: { to: 'RUNNING' } },
        { seq: 2, type: 'snapshot', payload: { phaseResult: result as never } },
      ] }],
    });
    expect(first.jobAcks).toEqual([{ jobId, ackedSeq: 2 }]);
    expect((await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).phaseResult).toEqual(result);

    const over = { ...result, violations: Array.from({ length: 51 }, (_, i) => `file-${i}`) };
    await sync({ jobs: [{ jobId, leaseEpoch, events: [
      { seq: 3, type: 'snapshot', payload: { phaseResult: over as never, currentPhase: 'gates' } },
    ] }] });
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).toEqual(expect.objectContaining({
      phaseResult: result, currentPhase: 'gates',
    }));
  });

  it('does not offer a budget-stopped PHASE job for requeue', async () => {
    const since = new Date(Date.now() - 60_000);
    const stopped = (command: string, feature: string) => prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'main', command, feature, profiles: [], maxCostUsd: 5,
      selectorLabels: [], requestedById: world.ids.dev, state: 'CANCELLED', cancelReason: budgetReason('policy-1'), finishedAt: new Date(),
    } });
    const run = await stopped('RUN', 'budget-run');
    await stopped('PHASE', 'budget-phase');
    const candidates = await app.get(FleetApprovalAskStore).findRequeueCandidates('policy-1', since, 10);
    expect(candidates.map((candidate) => candidate.jobId)).toEqual([run.id]);
  });

  it('a phase has one job, and the public route cannot requeue it', async () => {
    // The second dispatch collides with the phase alone, then with the phase and the active feature.
    await expect(dispatch('mission-other', 'phase-1')).rejects.toBeInstanceOf(DuplicatePhaseJobError);
    await expect(dispatch('mission-demo', 'phase-1')).rejects.toMatchObject({ prefix: 'fleet.phaseJobExists' });
    await expect(dispatch('mission-demo', 'phase-2')).rejects.toMatchObject({ prefix: 'fleet.jobs' });
    const job = await prisma.fleetJob.findUniqueOrThrow({ where: { missionPhaseId: 'phase-1' } });
    await prisma.fleetJob.update({ where: { id: job.id }, data: { state: 'FAILED' } });
    await request(server).post(`/api/projects/web/fleet/jobs/${job.id}/requeue`)
      .set({ Authorization: `Bearer ${world.tokens.dev}` }).expect(409);
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toEqual(expect.objectContaining({
      state: 'FAILED', leaseEpoch: job.leaseEpoch, phaseResult: job.phaseResult,
    }));
  });
});
