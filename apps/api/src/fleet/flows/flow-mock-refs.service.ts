import { Inject, Injectable, Logger } from '@nestjs/common';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { isDeepStrictEqual } from 'node:util';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { ThreadsService } from '../threads/threads.service';
import { FLEET_FLOW_REPOSITORY, type FleetFlowFeatureRecord, type FleetFlowRecord, type IFleetFlowRepository } from './domain/fleet-flow.domain';
import { FleetFlowCallsService } from './fleet-flow-calls.service';

/** The largest PRD the check reads as text. */
export const PRD_READ_MAX_BYTES = 1_048_576;

/**
 * mock-flow-checks: after the PRD review, koda's own check that the PRD still names every committed mock the
 * published spec names. A miss is recorded on the feature and stops nothing; a check that cannot be made records
 * nothing and logs one warning. It reads the forge, so it is called only outside a transaction.
 */
@Injectable()
export class FlowMockRefsService {
  private readonly logger = new Logger(FlowMockRefsService.name);

  constructor(
    private readonly calls: FleetFlowCallsService,
    private readonly threads: ThreadsService,
    @Inject(FLEET_FLOW_REPOSITORY) private readonly flows: IFleetFlowRepository,
    private readonly audit: AuditRecorder,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  /** `ref` is the commit the next step builds from. Never throws. */
  async checkMockRefs(flow: FleetFlowRecord, feature: FleetFlowFeatureRecord, ref: string): Promise<void> {
    if (feature.mockPaths.length === 0 || flow.entry !== 'THREAD' || flow.threadId === null) return;
    try {
      const spec = await this.threads.publishedSpecContent(flow.threadId, flow.repoId);
      const named = spec === null ? [] : feature.mockPaths.filter((path) => spec.includes(path));
      let missing: string[] = [];
      if (named.length > 0) {
        const file = await this.calls.readPrd(flow.repoId, feature.feature, ref);
        if (!file) return this.skipped(flow, feature, 'prd.json not readable');
        if (file.content.length > PRD_READ_MAX_BYTES) return this.skipped(flow, feature, 'prd.json too large');
        const text = file.content.toString('utf8');
        // A plain substring test, never a parse: a path may sit in any string. JSON may escape each `/`.
        missing = named.filter((path) => !text.includes(path) && !text.includes(path.replaceAll('/', '\\/'))).sort();
      }
      if (isDeepStrictEqual(missing, feature.mockRefsMissing)) return;
      await this.txManager.run(async () => {
        await this.flows.updateMockRefsMissing(feature.id, missing);
        await this.audit.record({
          key: 'system.flow.advance', resourceType: 'flow', resourceId: flow.id, projectId: flow.projectId,
          summary: 'flow mock references checked',
        });
      });
    } catch (error) {
      // Never the message: a forge or database error may carry a URL or file content.
      this.skipped(flow, feature, error instanceof RepoCheckException ? error.reason : (error as Error)?.constructor?.name);
    }
  }

  private skipped(flow: FleetFlowRecord, feature: FleetFlowFeatureRecord, reason: string): void {
    this.logger.warn(`Flow ${flow.id} feature ${feature.feature}: mock reference check skipped (${reason})`);
  }
}
