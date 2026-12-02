import { SLO_TARGETS, type SloTargets } from './slo-targets';

/**
 * US-005 (R3-45) — the SLO targets are constants, not settings: the dashboard page shows each value
 * against the target it is judged by, so the numbers live in one exported object instead of in the
 * page.
 */
describe('SLO_TARGETS', () => {
  it('AC-7: is the agreed target set', () => {
    expect(SLO_TARGETS).toEqual({
      retrievalLatencyP95MaxMs: 500,
      staleHitRateMax: 0.05,
      provenanceCoverageMin: 0.99,
      leakageIncidentsMax: 0,
    });
  });

  it('declares every SloTargets field as a number, so a consumer cannot read a missing target', () => {
    const targets: SloTargets = SLO_TARGETS;

    for (const value of Object.values(targets)) expect(typeof value).toBe('number');
    expect(Object.keys(targets).sort()).toEqual([
      'leakageIncidentsMax',
      'provenanceCoverageMin',
      'retrievalLatencyP95MaxMs',
      'staleHitRateMax',
    ]);
  });
});
