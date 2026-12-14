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

const CONFIGURED = 'openai/gpt-5';
const CATALOG = 'zai/glm-5';
const UNSERVED = 'deepseek/deepseek-chat';

describeIntegration('native thread catalog on thread create (PG, US-001)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let seq = 0;

  const cfg = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const asDev = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const createThread = (model: string) => request(server).post('/api/projects/web/threads').set(asDev())
    .send({ kind: 'PROJECT', title: `Catalog thread ${++seq}`, backend: { kind: 'native', model } });
  const threadRunner = () => prisma.runner.create({ data: {
    name: `native-catalog-runner-${++seq}`, apiKeyHash: `native-catalog-hash-${seq}`, os: 'linux', arch: 'x64', labels: ['linux'], capacity: 1,
    capabilities: { ...FLEET_CAPS, projectThreads: true, workspaceThreads: true,
      threadBackends: { native: [CONFIGURED], acp: [] }, threadNativeCatalog: [CATALOG] } as object,
    daemonVersion: '0.1.0', protocolVersion: 4, bootId: `native-catalog-boot-${seq}`, enabled: true,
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

  afterEach(async () => { await prisma.runner.deleteMany({ where: { name: { startsWith: 'native-catalog-runner-' } } }); });
  afterAll(async () => { await app?.close(); });

  it('AC-14: creates a PROJECT thread on a model in the stored native catalog', async () => {
    await threadRunner();
    await createThread(CATALOG).expect(201);
  });

  it('AC-15: refuses a model absent from configured and catalog models with the backend.model 409', async () => {
    await threadRunner();
    const res = await createThread(UNSERVED).expect(409);
    expect(res.body.message).toBe(`No enabled runner offers ${UNSERVED} (backend.model), so this thread could never run`);
  });
});
