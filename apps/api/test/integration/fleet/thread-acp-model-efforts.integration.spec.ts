import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { FLEET_CFG, IFleetConfig } from '../../../src/config/fleet.config';
import { fixtureDb } from '../../helpers/action-context';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 20_000 });

const EFFORTS = { cursor: { 'gpt-5.5': ['low', 'high'] } };
const unavailable = 'No enabled runner offers cursor (backend.agent), so this thread could never run';

describeIntegration('ACP model efforts on thread create (PG, US-002)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let seq = 0;

  const cfg = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const headers = () => ({ Authorization: `Bearer ${world.tokens.dev}`, 'Accept-Language': 'en' });
  const createThread = (effort?: string) => request(server).post('/api/projects/web/threads').set(headers())
    .send({ kind: 'PROJECT', title: `ACP effort thread ${++seq}`, backend: { kind: 'acp', agent: 'cursor', model: 'gpt-5.5', ...(effort ? { effort } : {}) } });
  const threadRunner = () => prisma.runner.create({ data: {
    name: `acp-effort-runner-${++seq}`, apiKeyHash: `acp-effort-hash-${seq}`, os: 'linux', arch: 'x64', labels: ['linux'], capacity: 1,
    capabilities: { ...FLEET_CAPS, projectThreads: true, workspaceThreads: true, threadBackends: {
      native: [], acp: ['cursor'], acpOffers: [{ agent: 'cursor', launchable: true, loggedIn: true, models: ['gpt-5.5'], efforts: [] }],
    }, threadAcpModelEfforts: EFFORTS } as object,
    daemonVersion: '0.1.0', protocolVersion: 4, bootId: `acp-effort-boot-${seq}`, enabled: true,
    lastSeenAt: new Date(), createdById: world.ids.root,
  } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    cfg().threadsEnabled = true;
  }, 30_000);

  afterEach(async () => { await prisma.runner.deleteMany({ where: { name: { startsWith: 'acp-effort-runner-' } } }); });
  afterAll(async () => { await app?.close(); });

  it('US-002 AC-8: creates a PROJECT thread for a keyed model and listed effort', async () => {
    await threadRunner();
    await createThread('high').expect(201);
  });

  it('US-002 AC-9: refuses a keyed model without effort through the existing localized refusal', async () => {
    await threadRunner();
    const res = await createThread().expect(409);
    expect(res.body.message).toBe(unavailable);
  });

  it('US-002 AC-10: refuses a keyed model with an unlisted effort through the existing localized refusal', async () => {
    await threadRunner();
    const res = await createThread('medium').expect(409);
    expect(res.body.message).toBe(unavailable);
  });
});
