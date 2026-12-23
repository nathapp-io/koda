import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../principal/actor-principal.loader';
import { InstanceMcpHostsDto, UpdateInstanceMcpHostsDto } from './dto/instance-mcp-hosts.dto';
import { InstancePasskeysDto, UpdateInstancePasskeysDto } from './dto/instance-passkeys.dto';
import { InstanceSecuritySettingDto, UpdateInstanceSecurityDto } from './dto/instance-security.dto';
import { InstanceSecurityService } from './instance-security.service';

export const INSTANCE_SECURITY_ROUTE_VARIANTS = {
  update: 'rest:admin-security.update',
  mcpHosts: 'rest:admin-security.mcp-hosts',
  passkeys: 'rest:admin-security.passkeys',
} as const;

/**
 * account-2fa US-007 — the approval command behind `PATCH /api/admin/security`.
 *
 * The route hands its body over as `{ security }`, exactly as the skill-source create hands over
 * `{ source }`: the command owns the body's validation, so the input the gate freezes is the parsed
 * one and the engine's second parse (no HTTP pipe there) refuses the same bodies the pipe does.
 *
 * thread-mcp US-002 adds the second route that holds the same key: `PATCH /admin/security/mcp-hosts`
 * hands over `{ mcpHosts }` and runs as its own variant, so an approval frozen for one setting can
 * never run the other — the registry keys a command by `(key, variant)`, and the frozen input is
 * re-parsed by the command that opened the request.
 *
 * `PATCH /admin/security/passkeys` is the third, `{ passkeys }`, for the PIN rule of passkey sign-in.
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

    this.commands.register(
      routeCommand<{ mcpHosts: UpdateInstanceMcpHostsDto }, InstanceMcpHostsDto>({
        key: 'instance.security.update',
        variant: INSTANCE_SECURITY_ROUTE_VARIANTS.mcpHosts,
        parse: (input) => {
          parseRouteInput(input, []);
          const source = input as Record<string, unknown>;
          return { mcpHosts: parseBody(UpdateInstanceMcpHostsDto, source['mcpHosts'] ?? {}) };
        },
        run: async (_principal, input) => await this.service.updateMcpPrivateHosts(input.mcpHosts.hosts),
        toResult: (result) => result,
      }, this.loader),
    );

    this.commands.register(
      routeCommand<{ passkeys: UpdateInstancePasskeysDto }, InstancePasskeysDto>({
        key: 'instance.security.update',
        variant: INSTANCE_SECURITY_ROUTE_VARIANTS.passkeys,
        parse: (input) => {
          parseRouteInput(input, []);
          const source = input as Record<string, unknown>;
          return { passkeys: parseBody(UpdateInstancePasskeysDto, source['passkeys'] ?? {}) };
        },
        run: async (_principal, input) =>
          await this.service.updateRequirePasskeyVerification(input.passkeys.requirePasskeyVerification),
        toResult: (result) => result,
      }, this.loader),
    );
  }
}
