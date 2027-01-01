import { Module } from '@nestjs/common';
import { DnsResolver } from './dns-resolver';
import { OutboundUrlGuard } from './outbound-url-guard';

/**
 * Operator release watch (US-004): the outbound destination guard on its own, so a module other
 * than `WebhookModule` can ask whether an address koda is about to store may be called at all. The
 * release watch asks it for the address of an environment before saving it, exactly as the webhook
 * routes ask it for a subscription.
 *
 * Only the guard is exported: `DnsResolver` is the guard's seam for tests and stays private to it.
 * `WEBHOOK_CFG` — the allow-list of hosts and CIDRs, which both uses share — arrives from the global
 * `ConfigBridgeModule`, so this module imports nothing.
 */
@Module({
  providers: [DnsResolver, OutboundUrlGuard],
  exports: [OutboundUrlGuard],
})
export class OutboundGuardModule {}
