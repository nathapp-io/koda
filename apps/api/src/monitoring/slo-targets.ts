/**
 * US-005 (R3-45) — the SLO targets the dashboard judges its values against.
 *
 * These are constants, not settings: there is no env var and no admin screen for them (out of scope
 * for this story), so the numbers live here and travel to the page inside `SloMetrics.targets`.
 */
export interface SloTargets {
  /** p95 retrieval latency may not exceed this. */
  retrievalLatencyP95MaxMs: number;
  /** At most this share of served results may be stale. */
  staleHitRateMax: number;
  /** At least this share of answers must carry provenance. */
  provenanceCoverageMin: number;
  /** Leakage incidents tolerated in the window. */
  leakageIncidentsMax: number;
}

export const SLO_TARGETS: SloTargets = {
  retrievalLatencyP95MaxMs: 500,
  staleHitRateMax: 0.05,
  provenanceCoverageMin: 0.99,
  leakageIncidentsMax: 0,
};
