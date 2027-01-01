import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import {
  CreateFleetEnvironmentDto,
  FleetEnvironmentDto,
  UpdateFleetEnvironmentDto,
} from './dto/fleet-environment.dto';
import { FleetEnvironmentsService } from './fleet-environments.service';

export const FLEET_ENVIRONMENT_ROUTE_VARIANTS = {
  create: 'rest:fleet-environments.create',
  update: 'rest:fleet-environments.update',
  remove: 'rest:fleet-environments.delete',
} as const;

/** The `{ id, patch }` input the update route freezes: an id-addressed write with a body. */
interface UpdateEnvironmentInput {
  id: string;
  patch: UpdateFleetEnvironmentDto;
}

/**
 * US-004: the three environment writes as route commands, registered the way the heartbeat routes
 * are, so an approval policy may hold any of them for a person.
 *
 * The body is validated here again, on the frozen input, exactly as the route's pipe validated it
 * before the gate: an approval request whose stored body the DTO refuses is refused instead of
 * running. None of the three carries a secret to redeem, so an approval releases the request and
 * the approved write runs its own transaction (`FleetEnvironmentsService`).
 */
@Injectable()
export class FleetEnvironmentRouteCommands implements OnModuleInit {
  constructor(
    private readonly commands: ApprovalCommandRegistry,
    private readonly environments: FleetEnvironmentsService,
    private readonly loader: ActorPrincipalLoader,
  ) {}

  onModuleInit(): void {
    this.commands.register(routeCommand<CreateFleetEnvironmentDto, FleetEnvironmentDto>({
      key: 'fleet.environment.create', variant: FLEET_ENVIRONMENT_ROUTE_VARIANTS.create,
      parse: (input) => parseBody(CreateFleetEnvironmentDto, input),
      run: (_principal, input) => this.environments.create(input),
      toResult: (result) => result,
    }, this.loader));
    this.commands.register(routeCommand<UpdateEnvironmentInput, FleetEnvironmentDto>({
      key: 'fleet.environment.update', variant: FLEET_ENVIRONMENT_ROUTE_VARIANTS.update,
      parse: (input) => {
        const { id } = parseRouteInput(input, ['id']);
        const { patch = {} } = input as { patch?: unknown };
        return { id, patch: parseBody(UpdateFleetEnvironmentDto, patch) };
      },
      run: (_principal, input) => this.environments.update(input.id, input.patch),
      toResult: (result) => result,
    }, this.loader));
    this.commands.register(routeCommand<{ id: string }, null>({
      key: 'fleet.environment.delete', variant: FLEET_ENVIRONMENT_ROUTE_VARIANTS.remove,
      parse: (input) => parseRouteInput(input, ['id']),
      run: async (_principal, input) => {
        await this.environments.remove(input.id);
        return null;
      },
    }, this.loader));
  }
}
