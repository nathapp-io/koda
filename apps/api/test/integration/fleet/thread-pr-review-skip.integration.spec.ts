import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { canRunDbTests } from '../../helpers/test-environment';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { putThreadLines, seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { fixtureDb } from '../../helpers/action-context';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;
const URL = 'https://github.com/acme/app/pull/7';

describeIntegration('thread first-PR review skip outcomes', () => {
  let app: NathApplication;
  let artifactDir: string | undefined;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env.FLEET_THREADS_ENABLED = 'true';
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-pr-review-skip-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'thread-pr-review-skip-runner');
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 1 } });
    await prisma.fleetRepo.update({
      where: { id: world.repoId },
      data: { autoReviewProfiles: ['fast'], autoReviewMaxCostUsd: new Prisma.Decimal('2.5') },
    });
  });

  afterAll(async () => {
    try { await app?.close(); }
    finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('AC-12: safely records not_allowed under system-writer audit coverage in throw mode', async () => {
    const seed: ThreadJobSeed = await seedThreadJobFor(prisma, world, runner, { feature: 'thread-pr-review-skip-ac12' });
    await prisma.threadWorktree.updateMany({
      where: { threadId: seed.threadId },
      data: { prRequestedById: world.ids.outsider, prRequestedByType: 'USER' },
    });
    await expect(putThreadLines(server, seed.runnerKey, { id: seed.jobId }, [JSON.stringify({
      type: 'published', sha: 'a'.repeat(40), paths: ['docs/spec.md'], ignored: [], specPresent: true,
      pr: { url: URL, number: 7, created: true },
    })], 0)).resolves.toBeGreaterThan(0);

    await expect(prisma.threadWorktree.findFirstOrThrow({
      where: { threadId: seed.threadId },
      select: { prReviewError: true },
    })).resolves.toEqual({ prReviewError: 'not_allowed' });
  });
});
