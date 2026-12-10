import { canRunDbTests } from '../../helpers/test-environment';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FleetReposService } from '../../../src/fleet/repos/fleet-repos.service';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('comment-command enabler disable (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let repos: FleetReposService;
  let world: FleetHttpWorld;
  let seq = 0;

  const repo = (enablerId: string) => db.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name: `enabler-${++seq}`,
      defaultBranch: 'main', githubInstallationId: BigInt(77), createdById: world.ids.root,
      commentCommands: true, commentCommandsEnabledById: enablerId, commentCommandsEnabledByType: 'USER',
      commentCommandsEnabledAt: new Date('2026-12-01T00:00:00.000Z'),
    },
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    repos = app.get(FleetReposService);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  it('AC-6: a stale expected enabler returns false and leaves comment commands enabled', async () => {
    const target = await repo(world.ids.root);
    await expect(withTestActor({ type: 'SYSTEM', id: 'pr-command' }, () => repos.disableCommentCommands(target.id, 'enabler_lost_access', world.ids.dev))).resolves.toBe(false);
    expect((await db.fleetRepo.findUniqueOrThrow({ where: { id: target.id } })).commentCommands).toBe(true);
    expect(await db.auditEntry.findFirst({ where: { key: 'system.pr-command.dispatch', resourceId: target.id } })).toBeNull();
  });

  it('AC-7/8: disabling for the current enabler clears attribution and records its audit entry', async () => {
    const target = await repo(world.ids.root);
    await expect(withTestActor({ type: 'SYSTEM', id: 'pr-command' }, () => repos.disableCommentCommands(target.id, 'enabler_lost_access', world.ids.root))).resolves.toBe(true);
    expect(await db.fleetRepo.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({
      commentCommands: false, commentCommandsEnabledById: null, commentCommandsEnabledByType: null,
      commentCommandsEnabledAt: null,
    });
    expect(await db.auditEntry.findFirst({
      where: {
        key: 'system.pr-command.dispatch', resourceId: target.id,
        summary: 'comment commands disabled: enabler_lost_access',
      },
    })).toMatchObject({ resourceType: 'fleet-repo', projectId: world.projectId });
  });
});
