import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { FleetRepoRef, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { FleetRepoFilesReader } from './fleet-repo-files.reader';
import { DispatchPreCheckService } from './dispatch-pre-check.service';
import { ForgeErrorException, NaxFileUnreadableException, RepoUnreachableException } from './repo-config.exceptions';

describe('DispatchPreCheckService', () => {
  const repo = { id: 'r1', defaultBranch: 'main' } as FleetRepoRef;
  let jobs: Pick<IFleetJobRepository, 'findRepo'>;
  let reader: Pick<FleetRepoFilesReader, 'read'>;
  let service: DispatchPreCheckService;

  beforeEach(() => {
    jobs = { findRepo: vi.fn(async () => repo) };
    reader = { read: vi.fn(async (foundRepo, path, ref) => ({ path, blobSha: 'sha', content: `${foundRepo.id}:${ref}` })) };
    service = new DispatchPreCheckService(jobs as IFleetJobRepository, reader as FleetRepoFilesReader);
  });

  it('AC-1 reads the RUN PRD at the requested ref', async () => {
    await expect(service.check({ repoId: 'r1', command: 'RUN', feature: 'f', ref: 'feat/f' })).resolves.toEqual({ kind: 'ok' });
    expect(reader.read).toHaveBeenCalledTimes(1);
    expect(reader.read).toHaveBeenCalledWith(repo, '.nax/features/f/prd.json', 'feat/f');
  });

  it('AC-2 reports a missing RUN PRD and its ref', async () => {
    vi.mocked(reader.read).mockRejectedValue(new NotFoundAppException({}, 'fleet.naxFile'));
    await expect(service.check({ repoId: 'r1', command: 'RUN', feature: 'f', ref: 'feat/f' })).resolves.toEqual({
      kind: 'missing', path: '.nax/features/f/prd.json', ref: 'feat/f',
    });
  });

  it('AC-3 reads a PLAN spec on the repository default branch when ref is omitted', async () => {
    await expect(service.check({ repoId: 'r1', command: 'PLAN', planFrom: 'docs/spec.md' })).resolves.toEqual({ kind: 'ok' });
    expect(reader.read).toHaveBeenCalledWith(repo, 'docs/spec.md', 'main');
  });

  it('AC-4 treats an existing but unreadable file as present', async () => {
    vi.mocked(reader.read).mockRejectedValue(new NaxFileUnreadableException('not_text'));
    await expect(service.check({ repoId: 'r1', command: 'RUN', feature: 'f' })).resolves.toEqual({ kind: 'ok' });
  });

  it('AC-5 returns unchecked on forge errors', async () => {
    vi.mocked(reader.read).mockRejectedValue(new ForgeErrorException());
    await expect(service.check({ repoId: 'r1', command: 'RUN', feature: 'f' })).resolves.toEqual({ kind: 'unchecked' });
  });

  it('AC-6 returns unchecked when the repository is unreachable', async () => {
    vi.mocked(reader.read).mockRejectedValue(new RepoUnreachableException('no_installation'));
    await expect(service.check({ repoId: 'r1', command: 'RUN', feature: 'f' })).resolves.toEqual({ kind: 'unchecked' });
  });

  it('AC-7 skips reading when the repository lookup returns null', async () => {
    vi.mocked(jobs.findRepo).mockResolvedValue(null);
    await expect(service.check({ repoId: 'gone', command: 'RUN', feature: 'f' })).resolves.toEqual({ kind: 'unchecked' });
    expect(reader.read).not.toHaveBeenCalled();
  });

  it('AC-8 does not read a REVIEW job', async () => {
    await expect(service.check({ repoId: 'r1', command: 'REVIEW' })).resolves.toEqual({ kind: 'ok' });
    expect(jobs.findRepo).not.toHaveBeenCalled();
    expect(reader.read).not.toHaveBeenCalled();
  });
});
