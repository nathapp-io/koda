import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ForbiddenAppException } from '@nathapp/nestjs-common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import { parseBody } from '../../approvals/route/parse-body';
import { parseRouteInput } from '../../approvals/route/parse-route-input';
import { routeCommand } from '../../approvals/route/route-command';
import { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import { isAgentPrincipal, type KodaPrincipal } from '../../auth/principal/koda-principal.types';
import { PermissionService } from '../../permissions/permission.service';
import { ApproveMockDto } from './dto/mock-approval.dto';
import { MockManageService } from './mock-manage.service';
import { MockReadService } from './mock-read.service';
import type { Actor } from './mocks.service';

export const MOCK_ROUTE_VARIANTS = {
  approve: 'rest:mocks.approve',
  withdraw: 'rest:mocks.withdraw',
} as const;

interface MockRouteInput {
  slug: string;
  projectId: string;
  mockId: string;
}

const ROUTE_NAMES = ['slug', 'projectId', 'mockId'] as const;

@Injectable()
export class MockRouteCommands implements OnModuleInit {
  constructor(
    private readonly commands: ApprovalCommandRegistry,
    private readonly manage: MockManageService,
    private readonly reads: MockReadService,
    private readonly permissions: PermissionService,
    private readonly loader: ActorPrincipalLoader,
  ) {}

  onModuleInit(): void {
    this.commands.register(routeCommand<MockRouteInput & { version: number }, void>({
      key: 'mock.approve', variant: MOCK_ROUTE_VARIANTS.approve,
      parse: (input) => {
        const route = parseRouteInput(input, ROUTE_NAMES);
        const { version } = parseBody(ApproveMockDto, { version: (input as Record<string, unknown>).version });
        return { ...route, version };
      },
      run: async (principal, input) => {
        const { actor, canAny } = await this.authorize(principal, input);
        await this.manage.approve(actor, input.projectId, input.mockId, input.version, canAny);
      },
    }, this.loader));

    this.commands.register(routeCommand<MockRouteInput, void>({
      key: 'mock.approve', variant: MOCK_ROUTE_VARIANTS.withdraw,
      parse: (input) => parseRouteInput(input, ROUTE_NAMES),
      run: async (principal, input) => {
        const { actor, canAny } = await this.authorize(principal, input);
        await this.manage.withdrawApproval(actor, input.projectId, input.mockId, canAny);
      },
    }, this.loader));
  }

  /** Read again when the command runs, so a held request is judged by what holds at its execution. */
  private async authorize(principal: KodaPrincipal, input: MockRouteInput): Promise<{ actor: Actor; canAny: boolean }> {
    const { allowed, reason } = await this.permissions.can(principal, 'mock.approve', { projectId: input.projectId });
    // `not-owner` is an own-row holder: the service compares the thread's creator.
    if (!allowed && reason !== 'not-owner') throw new ForbiddenAppException({}, 'permissions');
    await this.reads.requireVisibleMock(input.projectId, input.mockId);
    return { actor: { type: isAgentPrincipal(principal) ? 'AGENT' : 'USER', id: principal.id }, canAny: allowed };
  }
}
