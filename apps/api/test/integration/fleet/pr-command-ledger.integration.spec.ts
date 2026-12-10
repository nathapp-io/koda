import { PrismaService } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { canRunDbTests } from '../../helpers/test-environment';
import { PrismaFleetPrCommandRepository } from '../../../src/fleet/reviews/prisma-fleet-pr-command.repository';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { asTestActor, fixtureDb } from '../../helpers/action-context';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import type { NathApplication } from '@nathapp/nestjs-app';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('Fleet PR command ledger (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let commands: PrismaFleetPrCommandRepository;
  let seq = 0;

  const project = async () => {
    const id = ++seq;
    return prisma.project.create({ data: { name: `pr command ${id}`, slug: `pr-command-${id}`, key: `PC${id}` } });
  };
  const repo = async (projectId: string) => prisma.fleetRepo.create({
    data: { projectId, provider: 'github', owner: 'acme', name: `command-${++seq}`, defaultBranch: 'main', createdById: 'u0' },
  });
  const insert = (repoId: string, commentId = '991') => commands.insertCommand({
    repoId, prNumber: 7, commentId, command: 'review', authorLogin: 'alice',
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    commands = asTestActor(
      new PrismaFleetPrCommandRepository(app.get(TRANSACTION_MANAGER), app.get(PrismaService)),
      { type: 'SYSTEM', id: 'seed' },
    );
  }, 30_000);
  afterAll(async () => { await app?.close(); });

  it('AC-1: inserts a command with an unsettled outcome', async () => {
    const r = await repo((await project()).id);
    expect(await insert(r.id)).toMatchObject({ repoId: r.id, prNumber: 7, commentId: '991', outcome: null });
  });

  it('AC-2 and AC-3: deduplicates by repo and comment id and keeps one ledger row', async () => {
    const r = await repo((await project()).id);
    expect(await insert(r.id)).not.toBeNull();
    expect(await insert(r.id)).toBeNull();
    expect(await prisma.fleetPrCommand.count({ where: { repoId: r.id, commentId: '991' } })).toBe(1);
  });

  it('AC-4: accepts the same comment id on another repo', async () => {
    const projectId = (await project()).id;
    const first = await repo(projectId);
    const second = await repo(projectId);
    expect(await insert(first.id)).not.toBeNull();
    expect(await insert(second.id)).not.toBeNull();
  });

  it('AC-5: settles the outcome and job id', async () => {
    const r = await repo((await project()).id);
    const row = await insert(r.id);
    if (row === null) throw new Error('expected command insert');
    await commands.settle(row.id, { outcome: 'dispatched', jobId: 'j1' });
    expect(await prisma.fleetPrCommand.findUnique({ where: { id: row.id } })).toMatchObject({ outcome: 'dispatched', jobId: 'j1' });
  });

  it('AC-6: deleting the repo cascades to its command ledger rows', async () => {
    const r = await repo((await project()).id);
    await insert(r.id);
    await prisma.fleetRepo.delete({ where: { id: r.id } });
    expect(await prisma.fleetPrCommand.count({ where: { repoId: r.id } })).toBe(0);
  });

  it('AC-7: comment commands default to disabled', async () => {
    const r = await repo((await project()).id);
    expect(r.commentCommands).toBe(false);
  });
});
