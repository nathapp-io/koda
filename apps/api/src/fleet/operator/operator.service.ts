import { Inject, Injectable } from '@nestjs/common';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { remapPage } from '../../common/dto/koda-page.query';
import {
  OPERATOR_CHECK_IDS,
  OPERATOR_REPOSITORY,
  type FindingState,
  type IOperatorRepository,
} from './domain/operator.domain';
import { OperatorCheckDto, OperatorFindingDto, OperatorOverviewDto, OperatorProjectDto } from './dto/fleet-operator.dto';

/** What a page of findings asks for: the state, and the project when one is named. */
export interface ListFindingsFilter {
  state: FindingState;
  projectId?: string;
}

/**
 * US-004: the operator's reads. The service is the public face of the module — the controller never
 * sees the repository.
 */
@Injectable()
export class OperatorService {
  constructor(@Inject(OPERATOR_REPOSITORY) private readonly repo: IOperatorRepository) {}

  /**
   * Every check in the order of `OPERATOR_CHECK_IDS` — a check without a row is on and has never
   * run — plus the projects that have a stored finding.
   */
  async overview(now = new Date()): Promise<OperatorOverviewDto> {
    const [rows, openCounts, projects] = await Promise.all([
      this.repo.listChecks(),
      this.repo.countOpenFindings(),
      this.repo.listFindingProjects(),
    ]);
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    return {
      generatedAt: now.toISOString(),
      checks: OPERATOR_CHECK_IDS.map((id) => OperatorCheckDto.from(id, byId.get(id), openCounts.get(id) ?? 0)),
      projects: projects.map((project) => OperatorProjectDto.from(project)),
    };
  }

  /** A page of findings of one state; the ones still open when none is asked for. */
  async listFindings(filter: ListFindingsFilter, page: IPageOption): Promise<IPageResult<OperatorFindingDto>> {
    const query = filter.projectId === undefined
      ? { state: filter.state }
      : { state: filter.state, projectId: filter.projectId };
    return remapPage(await this.repo.findFindingPage(query, page), (finding) => OperatorFindingDto.from(finding));
  }
}
