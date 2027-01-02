import { vi } from 'vitest';
import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { CacheManager } from '@nathapp/nestjs-cache';
import { I18nWrapper } from '@nathapp/nestjs-common';
import { INotifyService, NOTIFY_SERVICE, PREFERENCE_SERVICE } from '@nathapp/nestjs-notify';
import { AfterCommitService } from '../../permissions/after-commit.service';
import { MembershipService } from '../../permissions/membership.service';
import { PermissionService } from '../../permissions/permission.service';
import { RoleAdminService } from '../../permissions/role-admin.service';
import { AgentsService } from '../../agents/agents.service';
import { EmailAvailability } from '../../email/email-availability';
import { EmailScheduleService } from '../../email/schedule/email-schedule.service';
import { AUTH_CFG, IAuthConfig, authConfig } from '../../config/auth.config';
import { RAG_CFG, IRagConfig } from '../../config/rag.config';
import { VCS_CFG, IVcsConfig, vcsConfig } from '../../config/vcs.config';
import { outboxConfig } from '../../config/outbox.config';
import { retentionConfig } from '../../config/retention.config';
import { LIVE_CFG, ILiveConfig } from '../../config/live.config';
import { WEBHOOK_CFG, IWebhookConfig } from '../../config/webhook.config';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { EMAIL_CFG, type IEmailConfig } from '../../config/email.config';
import {
  IProviderCredentialsConfig,
  PROVIDER_CREDENTIALS_CFG,
} from '../../config/provider-credentials.config';
import { type ISecretStoresConfig, SECRET_STORES_CFG } from '../../config/secret-stores.config';
import { ITwoFactorConfig, TWO_FACTOR_CFG } from '../../config/two-factor.config';
import { testFleetConfig } from './fleet-config';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { TelegramConnections } from '../../telegram/telegram-connections';
import { TelegramDeliveryService } from '../../telegram/telegram-delivery.service';

// Defaults are the vi.fn implementation, never mockResolvedValue: unit specs share a module cache, and
// vi.resetAllMocks() in an earlier file keeps a vi.fn(impl) default but wipes a mockResolvedValue one.
export const mockPrismaService = {
  client: {
    project: {
      findMany: vi.fn(async () => []),
    },
    projectMember: {
      findUnique: vi.fn(async () => null),
    },
    // AssistantModule's graph reaches VcsModule (TicketsModule → VcsModule); its `onModuleInit` polls
    // the active connections, so the module spec's `init()` needs the delegate to answer.
    vcsConnection: {
      findMany: vi.fn(async () => []),
    },
  },
} as unknown as PrismaService;

export const mockAuditRecorder = {
  record: vi.fn(async () => undefined),
  audited: vi.fn(<T>(fn: () => Promise<T>) => fn()),
} as unknown as AuditRecorder;

export const mockTransactionManager: ITransactionManager = {
  run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  getClient: () => undefined,
  isInTransaction: () => false,
};

export const mockAgentsService = {
  findByProject: async () => [],
  update: async () => undefined,
} as unknown as AgentsService;

export const mockCacheManager = {
  get: async () => undefined,
  set: async () => undefined,
  del: async () => undefined,
} as unknown as CacheManager;

export const mockOutboxService = {
  record: vi.fn(async (event: { type: string }) => ({ id: 'outbox-stub', ...event })),
} as unknown as OutboxService;

/** S4b US-001: NotificationPreferencesService injects the package preference service (global). */
export const mockPreferenceService = {
  getPreferences: vi.fn(async () => []),
  updatePreference: vi.fn(async () => ({})),
  isChannelEnabled: vi.fn(async () => true),
};

/** S4b US-001: NotificationPreferencesService injects EmailAvailability (global EmailCoreModule). */
export const mockEmailAvailability = {
  configured: true,
  config: () => ({ smtpUrl: null, from: null, webPublicUrl: null, delaySec: 300, approvalDelaySec: 60, maxAttempts: 5, inviteTtlDays: 7 }),
  webUrl: vi.fn((path: string) => `http://web.test${path}`),
} as unknown as EmailAvailability;

/** S4b US-001: EmailScheduleService is provided globally by EmailCoreModule; stub it for module specs. */
export const mockEmailScheduleService = {
  scheduleNotifications: vi.fn(async () => 0),
  scheduleMemberAdded: vi.fn(async () => undefined),
  startInviteSend: vi.fn(),
  claimDue: vi.fn(async () => []),
  closeAbandonedInvites: vi.fn(async () => 0),
  markSent: vi.fn(async () => undefined),
  markSkipped: vi.fn(async () => undefined),
  markFailed: vi.fn(async () => undefined),
  retryAt: vi.fn(async () => undefined),
} as unknown as EmailScheduleService;

/** S4b US-002: the dispatcher injects nestjs-notify's package service; stub it for module specs. */
export const mockNotifyService = {
  send: vi.fn(async () => undefined),
} as unknown as INotifyService;

/** operator-telegram US-005: `TelegramConnections` is provided by the global `TelegramCoreModule`; nobody is connected here. */
export const mockTelegramConnections = {
  connectedUserIds: vi.fn(async (_userIds: readonly string[]) => new Set<string>()),
  find: vi.fn(async () => null),
  block: vi.fn(async () => false),
  oweBlock: vi.fn(async () => undefined),
  owedBlocks: vi.fn(async () => []),
  owedBlock: vi.fn(async () => null),
  clearOwedBlock: vi.fn(async () => false),
} as unknown as TelegramConnections;

/** operator-telegram US-006: `TelegramDeliveryService` is provided by the global `TelegramCoreModule`; nothing is queued here. */
export const mockTelegramDeliveryService = {
  queueNotifications: vi.fn(async () => undefined),
  claimDue: vi.fn(async () => []),
  content: vi.fn(async () => ({ userDisabled: false, notification: null })),
  settle: vi.fn(async () => undefined),
  retryAt: vi.fn(async () => undefined),
  release: vi.fn(async () => undefined),
} as unknown as TelegramDeliveryService;

/** Permissions P1a US-003: PermissionService is exported by the global PermissionsModule; stub it for module specs. */
export const mockPermissionService = {
  can: vi.fn(async () => ({ allowed: true, reason: 'granted' })),
  effectiveKeys: vi.fn(async () => new Set<string>()),
  // Permissions P1 US-005: McpController asks which projects hold a tool's key when it builds a request's server.
  projectIdsWithKey: vi.fn(async () => ({ all: true as const })),
  // US-010: the thread repository re-checks a waiting batch's stored author with the route guard's own check.
  canHoldKey: vi.fn(async () => true),
} as unknown as PermissionService;

/** Permissions P1a US-003: MembershipService is exported by the global PermissionsModule; stub it for module specs. */
export const mockMembershipService = {
  isGlobalAdmin: vi.fn(async () => false),
  bindOwnerIfFirst: vi.fn(async () => undefined),
  bindBaseline: vi.fn(async () => undefined),
  setGlobalAdmin: vi.fn(async () => undefined),
  createBinding: vi.fn(async () => ({})),
  findBinding: vi.fn(async () => null),
  listBindings: vi.fn(async () => ({ records: [], total: 0, current: 1, size: 50, hasNext: false, hasPrev: false })),
  removeBinding: vi.fn(async () => undefined),
  removeAllBindings: vi.fn(async () => undefined),
  // Permissions P1 (US-003): `AgentsService` keeps no role write of its own, so nothing here calls
  // `invalidatePermissions`; a binding write invalidates the cache itself.
  invalidatePermissions: vi.fn(async () => undefined),
  afterCommit: vi.fn((fn: () => Promise<unknown>) => fn()),
} as unknown as MembershipService;

/** Permissions P1 web US-005: RoleAdminService is exported by the global PermissionsModule; invites ask it for the grant rules. */
export const mockRoleAdminService = {
  assertMayGrant: vi.fn(async () => ({})),
  listProjectRoles: vi.fn(async () => []),
} as unknown as RoleAdminService;

/**
 * US-006 (pr commands): `I18nWrapper` is provided by the global `KodaI18nModule` in the running app, and a
 * module spec does not load the real translation resources. A feature provider that renders a message from
 * a key (`PrCommandService`) therefore resolves this stub here, beside the other global providers.
 */
export const mockI18nWrapper = {
  translate: vi.fn((key: string) => key),
} as unknown as I18nWrapper;

/** Permissions P1a US-003: the approval engine's execution opens this scope; the real queue is dependency-free. */
export const mockAfterCommitService = new AfterCommitService();

export const mockAuthConfig: IAuthConfig = {
  jwtSecret: 'test-secret',
  jwtExpiresIn: '15m',
  jwtRefreshSecret: 'test-refresh-secret',
  jwtRefreshExpiresIn: '7d',
  apiKeySecret: 'test-api-key-secret',
  registrationEnabled: false,
};

export const mockRagConfig: IRagConfig = {
  embeddingProvider: 'ollama',
  embeddingModel: 'nomic-embed-text',
  ollamaBaseUrl: 'http://localhost:11434',
  openaiApiKey: '',
  lancedbPath: '/tmp/lancedb-test',
  inMemoryOnly: true,
  ftsIndexMode: 'disk',
  similarityHigh: 0.85,
  similarityMedium: 0.7,
  similarityLow: 0.5,
  ftsOptimizeStrategy: 'counter',
  ftsOptimizeThreshold: 100,
  ftsOptimizeIntervalMs: 60000,
  graphifyEnabledCacheTtlSec: 60,
};

export const mockVcsConfig: IVcsConfig = {
  encryptionKey: undefined,
  defaultPollingIntervalMs: 300000,
  githubApiUrl: 'https://api.github.com',
  gitlabApiUrl: 'https://gitlab.com/api/v4',
};

export const mockLiveConfig: ILiveConfig = { heartbeatMs: 25000, maxStreamsPerUser: 5 };

export const mockWebhookConfig: IWebhookConfig = {
  allowedHostnames: [],
  allowedCidrs: [],
  deliveryTimeoutMs: 5000,
};

export const mockFleetConfig: IFleetConfig = testFleetConfig();

/**
 * `EMAIL_CFG` is provided by the global `ConfigBridgeModule` in the running app, and the fleet review
 * timing reads the web public URL from it. A module spec that reaches `FleetReposModule` needs it, so
 * it is stubbed here beside the other global configs rather than in each spec.
 */
export const mockEmailConfig: IEmailConfig = {
  webPublicUrl: null,
  smtpUrl: null,
  from: null,
  delaySec: 300,
  approvalDelaySec: 60,
  maxAttempts: 5,
  inviteTtlDays: 7,
};

/** Provider credential vault (US-001): off by default, exactly as an unset env value behaves. */
export const mockProviderCredentialsConfig: IProviderCredentialsConfig = { encryptionKey: undefined };

/** secret-store-core: no store defined and no level bound, as an unset env behaves. */
export const mockSecretStoresConfig: ISecretStoresConfig = { stores: {}, bindings: {} };

/** account-2fa US-001: the 2FA key unset, as every environment without `TWO_FACTOR_ENCRYPTION_KEY`. */
export const mockTwoFactorConfig: ITwoFactorConfig = { encryptionKey: undefined };

@Global()
@Module({
  imports: [
    // ConfigModule.forRoot is required here (not a lightweight mock) because
    // ProjectsModule → AgentsModule → NathappAuthModule.forRootAsync requires a
    // real ConfigService that can resolve the JWT config object structure.
    ConfigModule.forRoot({
      isGlobal: true,
      load: [authConfig, vcsConfig, outboxConfig, retentionConfig],
      envFilePath: ['.env.test'],
    }),
    // AppModule registers it too: the knowledge trigger events (fleet/common/knowledge-events.ts).
    EventEmitterModule.forRoot(),
  ],
  providers: [
    { provide: AuditRecorder, useValue: mockAuditRecorder },
    { provide: PrismaService, useValue: mockPrismaService },
    { provide: TRANSACTION_MANAGER, useValue: mockTransactionManager },
    { provide: AgentsService, useValue: mockAgentsService },
    { provide: CacheManager, useValue: mockCacheManager },
    { provide: OutboxService, useValue: mockOutboxService },
    { provide: PREFERENCE_SERVICE, useValue: mockPreferenceService },
    { provide: NOTIFY_SERVICE, useValue: mockNotifyService },
    { provide: TelegramConnections, useValue: mockTelegramConnections },
    { provide: TelegramDeliveryService, useValue: mockTelegramDeliveryService },
    { provide: EmailAvailability, useValue: mockEmailAvailability },
    { provide: EmailScheduleService, useValue: mockEmailScheduleService },
    { provide: PermissionService, useValue: mockPermissionService },
    { provide: MembershipService, useValue: mockMembershipService },
    { provide: RoleAdminService, useValue: mockRoleAdminService },
    { provide: I18nWrapper, useValue: mockI18nWrapper },
    { provide: AfterCommitService, useValue: mockAfterCommitService },
    { provide: AUTH_CFG, useValue: mockAuthConfig },
    { provide: RAG_CFG, useValue: mockRagConfig },
    { provide: VCS_CFG, useValue: mockVcsConfig },
    { provide: LIVE_CFG, useValue: mockLiveConfig },
    { provide: WEBHOOK_CFG, useValue: mockWebhookConfig },
    { provide: FLEET_CFG, useValue: mockFleetConfig },
    { provide: EMAIL_CFG, useValue: mockEmailConfig },
    { provide: PROVIDER_CREDENTIALS_CFG, useValue: mockProviderCredentialsConfig },
    { provide: TWO_FACTOR_CFG, useValue: mockTwoFactorConfig },
    { provide: SECRET_STORES_CFG, useValue: mockSecretStoresConfig },
  ],
  exports: [AuditRecorder, PrismaService, TRANSACTION_MANAGER, ConfigModule, AgentsService, CacheManager, OutboxService, PREFERENCE_SERVICE, NOTIFY_SERVICE, TelegramConnections, TelegramDeliveryService, EmailAvailability, EmailScheduleService, PermissionService, MembershipService, RoleAdminService, I18nWrapper, AfterCommitService, AUTH_CFG, RAG_CFG, VCS_CFG, LIVE_CFG, WEBHOOK_CFG, FLEET_CFG, EMAIL_CFG, PROVIDER_CREDENTIALS_CFG, TWO_FACTOR_CFG, SECRET_STORES_CFG],
})
export class GlobalStubsModule {}
