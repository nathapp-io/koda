import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { runAsSystem } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { ActorPrincipalLoader, ActorUnavailableError } from '../../auth/principal/actor-principal.loader';
import type { KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { TicketType } from '../../common/enums';
import { FLEET_FLOW_QUESTIONS, FLEET_FLOW_STOPPED, parseFlowQuestionsPayload, parseFlowStoppedPayload, type FleetFlowQuestionsPayload, type FleetFlowStoppedPayload } from '../../notifications/fleet/fleet-notification-events';
import { formatQuestionsComment } from './flow-calls';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { TicketsService } from '../../tickets/tickets.service';
import { FleetJobTicketEffects } from '../tickets/fleet-job-ticket.effects';
import { FLEET_FLOW_REPOSITORY, openFlowTickets, type FleetFlowRecord, type IFleetFlowRepository } from './domain/fleet-flow.domain';
import { FLEET_FLOW_STEP_REPOSITORY, type IFleetFlowStepRepository } from './domain/fleet-flow-step.domain';

/** One lazily created ticket per flow; outbox retries reuse it and deduplicate the exact stop body. */
@Injectable()
@SystemWriter('system.flow.ticket')
export class FleetFlowStopTicketSubscriber implements OnModuleInit {
  private readonly logger = new Logger(FleetFlowStopTicketSubscriber.name);

  constructor(
    private readonly registry: FanOutPublisher,
    @Inject(FLEET_FLOW_REPOSITORY) private readonly flows: IFleetFlowRepository,
    @Inject(FLEET_FLOW_STEP_REPOSITORY) private readonly steps: IFleetFlowStepRepository,
    private readonly actors: ActorPrincipalLoader,
    private readonly tickets: TicketsService,
    private readonly effects: FleetJobTicketEffects,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  onModuleInit(): void {
    this.registry.register(FLEET_FLOW_STOPPED, this.handle);
    this.registry.register(FLEET_FLOW_QUESTIONS, this.handleQuestions);
  }

  readonly handleQuestions = async (payload: unknown): Promise<void> => {
    const p = parseFlowQuestionsPayload(payload);
    if (p === null) {
      this.logger.warn(`${FLEET_FLOW_QUESTIONS}: malformed payload skipped`);
      return;
    }
    await runAsSystem('flow', () => this.questionsTicket(p), {
      onBehalfOf: { type: p.creatorType, id: p.creatorId },
    });
  };

  readonly handle = async (payload: unknown): Promise<void> => {
    const p = parseFlowStoppedPayload(payload);
    if (p === null) {
      this.logger.warn(`${FLEET_FLOW_STOPPED}: malformed payload skipped`);
      return;
    }
    await runAsSystem('flow', () => this.stopTicket(p), {
      onBehalfOf: { type: p.creatorType, id: p.creatorId },
    });
  };

  private async stopTicket(p: FleetFlowStoppedPayload): Promise<void> {
    await this.commentForFeature(p, 'stop', () => {
      // An equal comment is not written twice, so the time tells two stops of a retried flow apart.
      const at = p.stoppedAt === undefined ? '' : ` at ${p.stoppedAt}`;
      return `Flow stopped (${p.stopReason})${at}: ${p.detail}`;
    });
  }

  private async questionsTicket(p: FleetFlowQuestionsPayload): Promise<void> {
    await this.commentForFeature(p, 'questions', (slug) => formatQuestionsComment({
      step: p.step, jobId: p.jobId, questions: p.questions,
      answerPath: `/api/projects/${slug}/flows/${p.flowId}/answers`,
    }));
  }

  /**
   * Writes `body` on the tickets the feature delivers (#849), or on the flow's own ticket when it delivers none that
   * is open. Keeps the flow lock through create, null-only link and comment, including the body's dedup read. None
   * of these writes may be deferred: a failed write must roll back and let the outbox retry.
   */
  private async commentForFeature(
    p: FleetFlowStoppedPayload | FleetFlowQuestionsPayload, what: string, body: (slug: string) => string,
  ): Promise<void> {
    await this.txManager.run(async () => {
      const flow = await this.flows.lockById(p.flowId);
      if (flow === null) return;
      const slug = await this.steps.projectSlug(p.projectId);
      if (slug === null) return;
      const feature = flow.features.find((candidate) => candidate.feature === p.feature);
      const delivered = feature ? openFlowTickets(feature).map(({ id }) => id) : [];
      const own = delivered.length > 0 ? null : await this.ownTicket(p, flow, feature?.id ?? null, slug, what);
      for (const ticketId of own === null ? delivered : [own]) {
        await this.effects.commentOnFlowTicket(ticketId, p.projectId, body(slug));
      }
    });
  }

  /**
   * The flow's own ticket: the one it has, the one a ruling opened for its RUN, the open one of an earlier flow of
   * the feature, or a new one. Null when a new one is needed and nobody can author it.
   */
  private async ownTicket(
    p: FleetFlowStoppedPayload | FleetFlowQuestionsPayload, flow: FleetFlowRecord, featureId: string | null, slug: string, what: string,
  ): Promise<string | null> {
    if (flow.ticketId != null) return flow.ticketId;
    const runId = featureId === null ? null : await this.steps.latestRunJobId(flow.id, featureId);
    const ofRun = runId === null ? null : await this.effects.openTicketOfRun(runId);
    if (ofRun !== null) return this.keep(flow.id, featureId, ofRun);

    const earlier = await this.flows.findOpenStopTicket(flow.repoId, p.feature);
    if (earlier !== null) return this.keep(flow.id, featureId, earlier.id);

    const principal = await this.author(p);
    if (principal === null) {
      this.logger.warn(`Flow ${p.flowId}: ticket author unavailable; ${what} ticket skipped`);
      return null;
    }
    const ticket = await this.tickets.create(slug, {
      type: TicketType.TASK,
      title: `Fleet flow: ${p.feature}`,
      description: `Flow ${p.flowId} on ${flow.branch}`,
    }, principal);
    await this.keep(flow.id, featureId, ticket.id);
    if (runId !== null) await this.effects.adoptForRun(runId, ticket, principal);
    return ticket.id;
  }

  private async keep(flowId: string, featureId: string | null, ticketId: string): Promise<string> {
    await bookkeeping('fleet.flow-bookkeeping', async () => {
      await this.steps.setTicket(flowId, ticketId);
      if (featureId !== null) await this.steps.addFeatureTicket(featureId, ticketId);
    });
    return ticketId;
  }

  private async author(p: FleetFlowStoppedPayload | FleetFlowQuestionsPayload): Promise<KodaPrincipal | null> {
    try {
      return await this.actors.load({ type: p.creatorType, id: p.creatorId });
    } catch (error) {
      if (!(error instanceof ActorUnavailableError)) throw error;
    }
    if (p.approverId === null) return null;
    try {
      return await this.actors.load({ type: 'USER', id: p.approverId });
    } catch (error) {
      if (!(error instanceof ActorUnavailableError)) throw error;
      return null;
    }
  }
}
