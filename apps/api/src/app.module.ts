import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { CacheModule, CacheStrategy } from '@nathapp/nestjs-cache';
import { LoggingModule } from '@nathapp/nestjs-logging';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { ThrottlerModule, DefaultThrottlerGuard } from '@nathapp/nestjs-throttler';
import { KodaPrismaClient } from './prisma/koda-prisma-client';
import { createPgAdapter } from './prisma/pg-adapter';
import { AuthModule } from './auth/auth.module';
import { PasskeyRuleModule } from './auth/passkeys/passkey-rule.module';
import { PasskeysModule } from './auth/passkeys/passkeys.module';
import { PasswordResetModule } from './auth/password-reset/password-reset.module';
import { UsersModule } from './users/users.module';
import { AgentsModule } from './agents/agents.module';
import { ProjectsModule } from './projects/projects.module';
import { ProjectMembersModule } from './projects/members/project-members.module';
import { ProjectAssigneesModule } from './projects/assignees/project-assignees.module';
import { ProjectInvitesModule } from './projects/invites/project-invites.module';
import { ProjectMcpModule } from './projects/mcp/project-mcp.module';
import { TicketsModule } from './tickets/tickets.module';
import { CommentsModule } from './comments/comments.module';
import { LabelsModule } from './labels/labels.module';
import { TicketLinksModule } from './ticket-links/ticket-links.module';
import { HealthModule } from './health/health.module';
import { CiSyncModule } from './fleet/ci-sync/ci-sync.module';
import { RagModule } from './rag/rag.module';
import { RetrievalModule } from './retrieval/retrieval.module';
import { WebhookModule } from './webhook/webhook.module';
import { CiWebhookModule } from './ci-webhook/ci-webhook.module';
import { VcsModule } from './vcs/vcs.module';
import { WebhookSecurityModule } from './webhook-security/webhook-security.module';
import { KodaDomainWriterModule } from './koda-domain-writer/koda-domain-writer.module';
import { OutboxModule } from './outbox/outbox.module';
import { OutboxAdminModule } from './outbox/outbox-admin.module';
import { LiveModule } from './live/live.module';
import { NotificationsModule } from './notifications/notifications.module';
import { EmailModule } from './email/email.module';
import { TelegramCoreModule } from './telegram/telegram-core.module';
import { TelegramModule } from './telegram/telegram.module';
import { RemindersModule } from './reminders/reminders.module';
import { MemoryModule } from './memory/memory.module';
import { CodeIntelModule } from './code-intel/code-intel.module';
import { EntityGraphModule } from './entity-graph/entity-graph.module';
import { ContextModule } from './context/context.module';
import { PolicyModule } from './policy/policy.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { FleetModule } from './fleet/fleet.module';
import { ActionContextModule } from './action-context/action-context.module';
import { HomeModule } from './home/home.module';
import { SkillsModule } from './skills/skills.module';
import { PermissionsModule } from './permissions/permissions.module';
import { PermissionsApiModule } from './permissions/permissions-api.module';
import { AuditLogModule } from './audit/audit-log.module';
import { ApprovalEngineModule } from './approvals/approval-engine.module';
import { ApprovalApiModule } from './approvals/approval-api.module';
import { DATABASE_CFG, IDatabaseConfig } from './config/database.config';
import { AppConfigModule } from './config/app-config.module';
import { globalThrottleLimit } from './config/throttle-limit';
import { ConfigBridgeModule } from './config/config-bridge.module';
import { KodaI18nModule } from './common/koda-i18n.module';

@Module({
  imports: [
    AppConfigModule,
    ConfigBridgeModule,
    ScheduleModule.forRoot(),
    // In-process trigger events (fleet/common/knowledge-events.ts); global, so emitters need no module import.
    // NotifyModule (via EmailModule) registers its own forRoot(): that is a second emitter, and the @OnEvent
    // listeners are subscribed on both, so keep this explicit registration rather than relying on notify's.
    EventEmitterModule.forRoot(),
    // US-006 (pr commands): the app's one i18n instance, global — a background writer (a comment command's
    // reply) has no request language and lives in a feature module.
    KodaI18nModule,
    LoggingModule.register({}),
    PrismaModule.forRootAsync({
      isGlobal: true,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        // Permissions P2 US-002: the API's client carries the context-less write guard.
        client: KodaPrismaClient,
        clientOptions: { adapter: createPgAdapter(config.getOrThrow<IDatabaseConfig>(DATABASE_CFG).url) },
        transaction: true,
      }),
    }),
    CacheModule.register({
      isGlobal: true,
      strategy: CacheStrategy.MEMORY,
      memory: {
        lruSize: 1000,
        ttl: '10m',
      },
    }),
    ThrottlerModule.forRootAsync({
      useFactory: () => ({
        throttlers: [{ name: 'default', ttl: 60000, limit: globalThrottleLimit() }],
      }),
    }),
    AuthModule,
    // auth-passwords US-003: the public reset-request route. `AuthModule` imports only the leaf
    // `PasswordResetStoreModule`, so this import does not close the auth → notifications cycle.
    PasswordResetModule,
    PasskeysModule,
    PasskeyRuleModule,
    UsersModule,
    AgentsModule,
    ProjectsModule,
    ProjectMembersModule,
    ProjectAssigneesModule,
    TicketsModule,
    CommentsModule,
    LabelsModule,
    TicketLinksModule,
    HealthModule,
    // Permissions P1d US-001: the action context, so a fleet write by an agent records its type.
    ActionContextModule,
    RagModule,
    RetrievalModule,
    WebhookModule,
    CiWebhookModule,
    VcsModule,
    WebhookSecurityModule,
    OutboxModule,
    OutboxAdminModule,
    LiveModule,
    NotificationsModule,
    EmailModule,
    // operator-telegram US-001: TelegramClient, global for the modules later stories add.
    TelegramCoreModule,
    // operator-telegram US-003: the user-facing Telegram settings routes.
    TelegramModule,
    RemindersModule,
    KodaDomainWriterModule,
    MemoryModule,
    CodeIntelModule,
    EntityGraphModule,
    ContextModule,
    PolicyModule,
    MonitoringModule,
    FleetModule,
    // CI copies of stored secrets: its outbox handler and sweep register from here.
    CiSyncModule,
    HomeModule,
    ProjectInvitesModule,
    // thread-mcp US-003: the project's HTTP MCP servers.
    ProjectMcpModule,
    SkillsModule,
    // Permissions P1a: imports the module so SystemRoleSeeder seeds the system roles at bootstrap.
    PermissionsModule,
    // Permissions P3e-1 (US-004): the gated role and binding routes, beside the engine they ask.
    PermissionsApiModule,
    AuditLogModule,
    ApprovalEngineModule,
    ApprovalApiModule,
  ],
  providers: [
    // H2: register the throttler guard globally so @Throttle decorators are enforced.
    // DefaultThrottlerGuard is exported (and injectable) via ThrottlerModule above.
    { provide: APP_GUARD, useClass: DefaultThrottlerGuard },
  ],
})
export class AppModule {}
