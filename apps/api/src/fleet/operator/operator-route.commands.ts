import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import { OperatorCheckDto } from './dto/fleet-operator.dto';
import { OperatorActionSwitchDto, UpdateOperatorActionDto } from './dto/operator-action.dto';
import { UpdateOperatorCheckDto } from './dto/update-operator-check.dto';
import { OperatorService } from './operator.service';

export const OPERATOR_ROUTE_VARIANTS = {
  /** US-005: the switch of one check, a `fleet.operator.check.update` write. */
  setEnabled: 'rest:fleet-operator.check.update',
  /** US-011: the switch of one action, a `fleet.operator.action.update` write. */
  setActionEnabled: 'rest:fleet-operator.action.update',
} as const;

/**
 * US-005: the operator's route commands — the switch `PATCH /fleet/operator/checks/:id` runs, and
 * US-011 the switch `PATCH /fleet/operator/actions/:id` runs. Registered like the runner routes'
 * writes so an approval policy can hold them for a person.
 */
@Injectable()
export class OperatorRouteCommands implements OnModuleInit {
  constructor(
    private readonly commands: ApprovalCommandRegistry,
    private readonly operator: OperatorService,
    private readonly loader: ActorPrincipalLoader,
  ) {}

  onModuleInit(): void {
    this.commands.register(routeCommand<{ id: string; patch: UpdateOperatorCheckDto }, OperatorCheckDto>({
      key: 'fleet.operator.check.update', variant: OPERATOR_ROUTE_VARIANTS.setEnabled,
      parse: (input) => {
        const ids = parseRouteInput(input, ['id']);
        const { patch = {} } = input as { patch?: unknown };
        return { ...ids, patch: parseBody(UpdateOperatorCheckDto, patch) };
      },
      run: (_principal, input) => this.operator.setEnabled(input.id, input.patch.enabled),
      toResult: (result) => result,
    }, this.loader));

    this.commands.register(routeCommand<{ id: string; patch: UpdateOperatorActionDto }, OperatorActionSwitchDto>({
      key: 'fleet.operator.action.update', variant: OPERATOR_ROUTE_VARIANTS.setActionEnabled,
      parse: (input) => {
        const ids = parseRouteInput(input, ['id']);
        const { patch = {} } = input as { patch?: unknown };
        return { ...ids, patch: parseBody(UpdateOperatorActionDto, patch) };
      },
      run: (_principal, input) => this.operator.setActionEnabled(input.id, input.patch.enabled),
      toResult: (result) => result,
    }, this.loader));
  }
}
