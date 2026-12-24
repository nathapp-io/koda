import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../../../src/fleet/threads/domain/chat-thread.domain';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, resetThrottle } from '../../helpers/http-app';
import { FLEET_CAPS, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';
import type { RunnerCapabilities } from '../../../src/fleet/common/protocol';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

/**
 * Review M4 (v0.5.12..#661): the queued-thread holder reads and the confirmed-stop fence from #658 had only
 * mocked-Prisma tests. These run the real relation filters: the scope filter on `slotHolders`, the hidden-holder
 * count from `slotSessionCounts`, and the `expectedJobId` / `expectedTurnId` fence in `command()`.
 */
describeIntegration('thread slot holders and the confirmed stop (review M4)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let threads: ChatThreadRepository;
  let n = 0;
  const server = () => app.getHttpServer();

  const runner = async () => {
    n += 1;
    return db.runner.create({ data: {
      name: `slot-runner-${n}`, apiKeyHash: `slot-hash-${n}`, os: 'linux', arch: 'x64', labels: [], capacity: 2, threadCapacity: 2,
      capabilities: { ...FLEET_CAPS, threadWrite: true } satisfies RunnerCapabilities as object, daemonVersion: '0.1.0', protocolVersion: 4, bootId: `slot-boot-${n}`,
      enabled: true, lastSeenAt: new Date(), createdById: world.ids.root,
    } });
  };

  const thread = (kind: 'REPO' | 'WORKSPACE', createdById: string) => {
    n += 1;
    return db.chatThread.create({ data: {
      kind, projectId: world.projectId, repoId: kind === 'REPO' ? world.repoId : null, baseRef: kind === 'REPO' ? 'main' : null,
      feature: kind === 'REPO' ? `slot-${n}` : null, title: `Slot ${n}`, createdById, createdByType: 'USER',
      backend: { kind: 'native', model: 'm1' }, skills: [],
    } });
  };

  /** A RUNNING SESSION turn on `runnerId`, with a streaming assistant reply unless `streaming` is false. */
  const session = async (threadId: string, runnerId: string, opts: { streaming?: boolean; action?: 'SESSION' | 'PUBLISH' } = {}) => {
    const job = await db.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'main', command: 'THREAD', feature: `thread-${threadId}`, profiles: [],
      maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.root, requestedByType: 'USER', threadId,
      runnerId, state: 'RUNNING', leaseEpoch: 2,
    } });
    await db.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId, action: opts.action ?? 'SESSION', initialMessageId: null, instructions: '',
      backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    await db.chatMessage.create({ data: {
      threadId, seq: 1, role: 'assistant', status: opts.streaming === false ? 'complete' : 'streaming', content: '', jobId: job.id, turnId: 'turn-1',
    } });
    return job;
  };

  const stopUrl = (threadId: string, query: Record<string, string>) =>
    `/api/projects/web/threads/${threadId}/stop?${new URLSearchParams(query).toString()}`;
  const stopCommands = (jobId: string) => db.fleetCommand.count({ where: { jobId, type: 'THREAD_STOP_TURN' } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    app.get<IFleetConfig>(FLEET_CFG).threadsEnabled = true;
    threads = app.get<ChatThreadRepository>(CHAT_THREAD_REPOSITORY);
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  beforeEach(() => resetThrottle(app));

  describe('slotHolders and slotSessionCounts', () => {
    it('names only holders in the requested scope and counts every session on the runner', async () => {
      const box = await runner();
      const repoThread = await thread('REPO', world.ids.dev);
      const otherWorkspace = await thread('WORKSPACE', world.ids.outsider);
      const repoJob = await session(repoThread.id, box.id);
      await session(otherWorkspace.id, box.id);

      const holders = await threads.slotHolders({ kind: 'project', projectId: world.projectId }, [box.id]);
      const counts = await threads.slotSessionCounts([box.id]);

      expect(holders).toEqual([{
        id: repoThread.id, title: repoThread.title, createdById: world.ids.dev, jobId: repoJob.id, runnerId: box.id, turnId: 'turn-1',
      }]);
      expect(counts.get(box.id)).toBe(2);
    });

    it('a workspace scope sees only that user\'s own thread', async () => {
      const box = await runner();
      const mine = await thread('WORKSPACE', world.ids.dev);
      const theirs = await thread('WORKSPACE', world.ids.outsider);
      await session(mine.id, box.id);
      await session(theirs.id, box.id);

      const holders = await threads.slotHolders({ kind: 'workspace', userId: world.ids.dev }, [box.id]);

      expect(holders.map((holder) => holder.id)).toEqual([mine.id]);
    });

    it('counts and lists only RUNNING SESSION turns on the named runners', async () => {
      const box = await runner();
      const elsewhere = await runner();
      const publishing = await thread('REPO', world.ids.dev);
      const onOther = await thread('REPO', world.ids.dev);
      await session(publishing.id, box.id, { action: 'PUBLISH' });
      await session(onOther.id, elsewhere.id);

      expect(await threads.slotHolders({ kind: 'project', projectId: world.projectId }, [box.id])).toEqual([]);
      expect((await threads.slotSessionCounts([box.id])).get(box.id)).toBeUndefined();
    });

    it('leaves turnId unset when no assistant reply is streaming', async () => {
      const box = await runner();
      const quiet = await thread('REPO', world.ids.dev);
      await session(quiet.id, box.id, { streaming: false });

      const [holder] = await threads.slotHolders({ kind: 'project', projectId: world.projectId }, [box.id]);

      expect(holder?.turnId).toBeUndefined();
    });
  });

  describe('confirmed stop fence', () => {
    it('sends the stop when the job and the streaming turn both match', async () => {
      const box = await runner();
      const target = await thread('REPO', world.ids.root);
      const job = await session(target.id, box.id);

      await request(server()).post(stopUrl(target.id, { expectedJobId: job.id, expectedTurnId: 'turn-1' }))
        .set({ Authorization: `Bearer ${world.tokens.root}` }).expect(200);

      expect(await stopCommands(job.id)).toBe(1);
    });

    it.each([
      ['a different job id', { expectedJobId: 'not-the-job', expectedTurnId: 'turn-1' }],
      ['a different turn id', { expectedTurnId: 'turn-2' }],
    ])('answers 409 and sends nothing for %s', async (_name, override) => {
      const box = await runner();
      const target = await thread('REPO', world.ids.root);
      const job = await session(target.id, box.id);

      await request(server()).post(stopUrl(target.id, { expectedJobId: job.id, expectedTurnId: 'turn-1', ...override }))
        .set({ Authorization: `Bearer ${world.tokens.root}` }).expect(409);

      expect(await stopCommands(job.id)).toBe(0);
    });

    it('answers 409 when the turn has finished (no streaming reply)', async () => {
      const box = await runner();
      const target = await thread('REPO', world.ids.root);
      const job = await session(target.id, box.id, { streaming: false });

      await request(server()).post(stopUrl(target.id, { expectedJobId: job.id, expectedTurnId: 'turn-1' }))
        .set({ Authorization: `Bearer ${world.tokens.root}` }).expect(409);

      expect(await stopCommands(job.id)).toBe(0);
    });

    it('admits the thread\'s creator', async () => {
      const box = await runner();
      const target = await thread('REPO', world.ids.dev);
      const job = await session(target.id, box.id);

      await request(server()).post(stopUrl(target.id, { expectedJobId: job.id, expectedTurnId: 'turn-1' }))
        .set({ Authorization: `Bearer ${world.tokens.dev}` }).expect(200);

      expect(await stopCommands(job.id)).toBe(1);
    });
  });
});
