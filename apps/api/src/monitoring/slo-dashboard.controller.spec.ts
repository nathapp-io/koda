import type { Mocked } from 'vitest';
import { REQUIRES_METADATA } from '../permissions/requires.decorator';
import { SloDashboardController } from './slo-dashboard.controller';
import { SloDashboardService, SloMetrics } from './slo-dashboard.service';
import { SLO_TARGETS } from './slo-targets';

function createMockSloDashboardService() {
  return {
    getSloMetrics: vi.fn(),
    recordQueryMetric: vi.fn(),
    recordStaleHit: vi.fn(),
  } as unknown as Mocked<SloDashboardService>;
}

const sampleMetrics: SloMetrics = {
  retrievalLatency: {
    p50: 45,
    p95: 200,
    p99: 480,
    sampleCount: 150,
  },
  staleHitRate: 0.03,
  provenanceCoverage: 0.99,
  leakageIncidents: 0,
  memoryGrowthRate: 12.5,
  // US-005: the route passes the service answer through, targets included.
  targets: SLO_TARGETS,
};

describe('SloDashboardController', () => {
  let controller: SloDashboardController;
  let service: ReturnType<typeof createMockSloDashboardService>;

  beforeEach(() => {
    service = createMockSloDashboardService();
    controller = new SloDashboardController(service);
  });

  describe('GET /admin/slos', () => {
    it('US-010: declares @Requires(admin.slo.read)', () => {
      const fn = (SloDashboardController.prototype as unknown as Record<string, object>)['getSloMetrics'];

      expect(Reflect.getMetadata(REQUIRES_METADATA, fn)).toEqual({
        keys: ['admin.slo.read'],
        mode: 'all',
        enforcedBy: 'guard',
      });
    });

    // AC-7: GET /admin/slos?from=X&to=Y returns the full SloMetrics object as JSON
    it('calls getSloMetrics with parsed from/to dates and returns full SloMetrics', async () => {
      service.getSloMetrics.mockResolvedValue(sampleMetrics);

      const result = await controller.getSloMetrics('2026-05-01T00:00:00Z', '2026-05-08T00:00:00Z');

      expect(service.getSloMetrics).toHaveBeenCalledWith({
        from: new Date('2026-05-01T00:00:00Z'),
        to: new Date('2026-05-08T00:00:00Z'),
      });
      expect(result.ret).toBe(0);
      expect(result.data).toEqual(sampleMetrics);
    });

    it('supports missing from query param', async () => {
      service.getSloMetrics.mockResolvedValue(sampleMetrics);

      const result = await controller.getSloMetrics(undefined, '2026-05-08T00:00:00Z');

      expect(service.getSloMetrics).toHaveBeenCalledWith({
        from: expect.any(Date),
        to: new Date('2026-05-08T00:00:00Z'),
      });
      expect(result.ret).toBe(0);
    });

    it('supports missing to query param', async () => {
      service.getSloMetrics.mockResolvedValue(sampleMetrics);

      const result = await controller.getSloMetrics('2026-05-01T00:00:00Z', undefined);

      expect(service.getSloMetrics).toHaveBeenCalledWith({
        from: new Date('2026-05-01T00:00:00Z'),
        to: expect.any(Date),
      });
      expect(result.ret).toBe(0);
    });

    it('defaults to 24-hour window when no params provided', async () => {
      vi.useFakeTimers().setSystemTime(new Date('2026-09-28T12:00:00Z'));
      service.getSloMetrics.mockResolvedValue(sampleMetrics);

      try {
        const result = await controller.getSloMetrics(undefined, undefined);

        const callArgs = service.getSloMetrics.mock.calls[0][0];
        expect(callArgs.to.getTime()).toBe(new Date('2026-09-28T12:00:00Z').getTime());
        const dayMs = 24 * 60 * 60 * 1000;
        expect(callArgs.to.getTime() - callArgs.from.getTime()).toBe(dayMs);
        expect(result.ret).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('wraps result with JsonResponse.Ok', async () => {
      service.getSloMetrics.mockResolvedValue(sampleMetrics);

      const result = await controller.getSloMetrics(undefined, undefined);

      expect(result.ret).toBe(0);
      expect(result.data).toBeDefined();
    });
  });
});
