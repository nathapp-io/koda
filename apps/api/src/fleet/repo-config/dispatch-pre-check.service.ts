import { Inject, Injectable, Logger } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { FLEET_JOB_REPOSITORY } from '../jobs/domain/fleet-job.domain';
import type { FleetRepoRef, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { FLEET_REPO_FILES_READER } from './fleet-repo-files.reader';
import type { FleetRepoFilesReader } from './fleet-repo-files.reader';
import { NaxFileUnreadableException } from './repo-config.exceptions';

export type DispatchPreCheck =
  | { kind: 'ok' }
  | { kind: 'missing'; path: string; ref: string }
  | { kind: 'unchecked' };

export interface DispatchPreCheckInput {
  repoId: string;
  command: 'RUN' | 'PLAN' | 'REVIEW' | 'FIX';
  feature?: string;
  ref?: string;
  planFrom?: string;
}

@Injectable()
export class DispatchPreCheckService {
  private readonly logger = new Logger(DispatchPreCheckService.name);

  constructor(
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobs: Pick<IFleetJobRepository, 'findRepo'>,
    @Inject(FLEET_REPO_FILES_READER) private readonly reader: FleetRepoFilesReader,
  ) {}

  async check(input: DispatchPreCheckInput): Promise<DispatchPreCheck> {
    if (input.command === 'REVIEW' || input.command === 'FIX') return { kind: 'ok' };

    const path = input.command === 'RUN'
      ? input.feature ? `.nax/features/${input.feature}/prd.json` : null
      : input.planFrom ?? null;
    if (!path) return { kind: 'unchecked' };

    let repo: FleetRepoRef | null = null;
    try {
      repo = await this.jobs.findRepo(input.repoId);
      if (!repo) return { kind: 'unchecked' };
      const ref = input.ref ?? repo.defaultBranch;
      await this.reader.read(repo, path, ref);
      return { kind: 'ok' };
    } catch (error) {
      if (error instanceof NotFoundAppException && repo) {
        return { kind: 'missing', path, ref: input.ref ?? repo.defaultBranch };
      }
      if (error instanceof NaxFileUnreadableException) return { kind: 'ok' };
      const errorClass = error instanceof Error ? error.constructor.name : typeof error;
      this.logger.warn(`Dispatch pre-check unchecked: ${errorClass}`);
      return { kind: 'unchecked' };
    }
  }
}
