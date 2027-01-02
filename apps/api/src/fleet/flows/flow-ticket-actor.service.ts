import { Inject, Injectable } from '@nestjs/common';
import { ActorPrincipalLoader, ActorUnavailableError } from '../../auth/principal/actor-principal.loader';
import type { TicketActor } from '../tickets/fleet-tickets.service';
import type { FleetFlowRecord } from './domain/fleet-flow.domain';
import { FLEET_FLOW_STEP_REPOSITORY, type IFleetFlowStepRepository } from './domain/fleet-flow-step.domain';

/** #849: who a flow's RUN starts tickets as, which is the flow's creator. */
@Injectable()
export class FlowTicketActorService {
  constructor(
    private readonly actors: ActorPrincipalLoader,
    @Inject(FLEET_FLOW_STEP_REPOSITORY) private readonly steps: Pick<IFleetFlowStepRepository, 'projectSlug'>,
  ) {}

  /** Undefined when the creator can no longer act or the project is gone: the job runs and the tickets stay as they are. */
  async forFlow(flow: Pick<FleetFlowRecord, 'projectId' | 'createdByType' | 'createdById'>): Promise<TicketActor | undefined> {
    const projectSlug = await this.steps.projectSlug(flow.projectId);
    if (projectSlug === null) return undefined;
    try {
      return { principal: await this.actors.load({ type: flow.createdByType, id: flow.createdById }), projectSlug };
    } catch (error) {
      if (error instanceof ActorUnavailableError) return undefined;
      throw error;
    }
  }
}
