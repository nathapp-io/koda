import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule, mockWebhookConfig } from '../../common/test-helpers/global-stubs.module';
import { WEBHOOK_CFG } from '../../config/webhook.config';
import { DnsResolver } from './dns-resolver';
import { OutboundGuardModule } from './outbound-guard.module';
import { OutboundUrlGuard } from './outbound-url-guard';

/**
 * Operator release watch (US-004): `DnsResolver` and `OutboundUrlGuard` moved out of `WebhookModule`
 * into this module, so a second module — the release watch — checks an environment's address with
 * the very guard the webhooks use, against the same allow-list (`WEBHOOK_CFG`, provided globally by
 * `ConfigBridgeModule`).
 */
describe('OutboundGuardModule', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('provides the guard with its DNS seam and the shared webhook allow-list', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [GlobalStubsModule, OutboundGuardModule],
    }).compile();

    expect(moduleRef.get(DnsResolver)).toBeInstanceOf(DnsResolver);
    expect(moduleRef.get(OutboundUrlGuard)).toBeInstanceOf(OutboundUrlGuard);
    expect(moduleRef.get(WEBHOOK_CFG)).toBe(mockWebhookConfig);
  });

  it('exports the guard only: the DNS seam stays private to it', () => {
    expect(Reflect.getMetadata('exports', OutboundGuardModule)).toEqual([OutboundUrlGuard]);
  });
});
