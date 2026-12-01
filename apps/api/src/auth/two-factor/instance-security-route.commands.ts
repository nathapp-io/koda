import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../principal/actor-principal.loader';
import { InstanceSecuritySettingDto, UpdateInstanceSecurityDto } from './dto/instance-security.dto';
import { InstanceSecurityService } from './instance-security.service';

export const INSTANCE_SECURITY_ROUTE_VARIANTS = {
  update: 'rest:admin-security.update',
} as const;

/**
 * account-2fa US-007 — the approval command behind `PATCH /api/admin/security`.
 *
 * The route hands its body over as `{ security }`, exactly as the skill-source create hands over
 * `{ source }`: the command owns the body's validation, so the input the gate freezes is the parsed
 * one and the engine's second parse (no HTTP pipe there) refuses the same bodies the pipe does.
 */
@Injectable()
export class InstanceSecurityRouteCommands implements OnModuleInit {
  constructor(
    private readonly commands: ApprovalCommandRegistry,
    private readonly service: InstanceSecurityService,
    private readonly loader: ActorPrincipalLoader,
  ) {}

  onModuleInit(): void {
    this.commands.register(
      routeCommand<{ security: UpdateInstanceSecurityDto }, InstanceSecuritySettingDto>({
        key: 'instance.security.update',
        variant: INSTANCE_SECURITY_ROUTE_VARIANTS.update,
        parse: (input) => {
          parseRouteInput(input, []);
          const source = input as Record<string, unknown>;
          return { security: parseBody(UpdateInstanceSecurityDto, source['security'] ?? {}) };
        },
        run: async (_principal, input) => await this.service.update(input.security.requireTwoFactor),
        toResult: (result) => result,
      }, this.loader),
    );
  }
}
