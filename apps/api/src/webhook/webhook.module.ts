import { ApprovalEngineModule } from '../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../auth/auth-repository.module';
import { WebhookRouteCommands } from './webhook-route.commands';
import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { WebhookController } from './webhook.controller';
import { WebhookService } from './webhook.service';
import { WebhookDispatchModule } from './webhook-dispatch.module';
import { WebhookDeliveryHandler } from './webhook-delivery.handler';
import { WebhookOutboxSubscriber } from './webhook-outbox.subscriber';
import { PrismaWebhookRepository } from './prisma-webhook.repository';
import { WEBHOOK_REPOSITORY } from './domain/webhook.domain';
import { OutboundGuardModule } from './outbound/outbound-guard.module';
import { OutboundHttpClient } from './outbound/outbound-http-client';
import { OutboxModule } from '../outbox/outbox.module';
import { ProjectAccessModule } from '../projects/project-access.module';

@Module({
  // US-004 (operator-release-watch): `DnsResolver` and `OutboundUrlGuard` moved into the shared
  // `OutboundGuardModule`, so the release watch checks an environment's address with the same guard
  // the webhook routes use. The module provides the guard; `OutboundHttpClient` and `WebhookService`
  // resolve that one instance.
  imports: [WebhookDispatchModule, ApprovalEngineModule, AuthRepositoryModule, PrismaModule, OutboxModule, ProjectAccessModule, OutboundGuardModule],
  controllers: [WebhookController],
  providers: [
    WebhookRouteCommands,
    PrismaWebhookRepository,
    { provide: WEBHOOK_REPOSITORY, useExisting: PrismaWebhookRepository },
    WebhookService,
    WebhookDeliveryHandler,
    WebhookOutboxSubscriber,
    OutboundHttpClient,
  ],
  exports: [WebhookService, WebhookDispatchModule, WebhookDeliveryHandler],
})
export class WebhookModule {}
