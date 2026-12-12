/**
 * How stale an agent's recorded last use has to be before the auth guard writes it again (US-001).
 *
 * The guard reads the agent row on every key request and would otherwise write `Agent.lastUsedAt` on
 * every one of them: a busy agent would turn each call into a write. One minute is the display
 * granularity the agent list shows, so the conditional write (`PrismaAuthRepository.touchAgentLastUsed`)
 * coalesces everything an agent does inside that window into a single row update.
 */
export const AGENT_LAST_USED_WRITE_INTERVAL_MS = 60_000;
