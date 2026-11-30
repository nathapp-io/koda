import { canRunDbTests } from '../../helpers/test-environment';
/**
 * R3-36: the admin repo listing names each repo's project. `GET /projects` lists only the projects the
 * caller can open, so the page cannot resolve every `projectId` itself; the repo carries its project's
 * slug and name instead.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/fleet-repo-list-project.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface RepoRow { id: string; projectId: string; project: { slug: string; name: string } | null }
interface Page { records: RepoRow[] }

describeIntegration('fleet repo listing names the project (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(() => { resetThrottle(app); });

  it('GET /api/fleet/repos returns each repo with its project slug and name', async () => {
    const project = await db.project.findUniqueOrThrow({ where: { id: world.projectId } });
    const repo = await db.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: 'r3-36-list',
        defaultBranch: 'main', githubInstallationId: BigInt(77), createdById: world.ids.root,
      },
    });

    const page = data<Page>(
      await request(server()).get('/api/fleet/repos').set({ Authorization: `Bearer ${world.tokens.root}` }).expect(200),
    );

    const row = page.records.find(r => r.id === repo.id);
    expect(row?.project).toEqual({ slug: project.slug, name: project.name });
  });

  it('PATCH answers carry the project too, so a row the page replaces keeps its label', async () => {
    const project = await db.project.findUniqueOrThrow({ where: { id: world.projectId } });
    const repo = await db.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: 'r3-36-patch',
        defaultBranch: 'main', githubInstallationId: BigInt(77), createdById: world.ids.root,
      },
    });

    const body = data<RepoRow>(
      await request(server()).patch(`/api/fleet/repos/${repo.id}/fix-checks`)
        .set({ Authorization: `Bearer ${world.tokens.root}` }).send({ trustDetectedChecks: true }).expect(200),
    );

    expect(body.project).toEqual({ slug: project.slug, name: project.name });
  });
});
