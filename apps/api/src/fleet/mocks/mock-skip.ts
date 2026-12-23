/** mock-publish: which skip reasons another publish can clear. */
import type { ThreadMockSkipReason } from '@nathapp/fleet-protocol';

/**
 * Every known reason: each clears once its cause is fixed (`unsupported`: the runner is updated). The web keeps the
 * same list (`apps/web/lib/mock-skip.ts`).
 */
export const RETRYABLE_MOCK_SKIP_REASONS = ['unsupported', 'fetch_failed', 'checksum_mismatch', 'unsafe_path', 'not_committed', 'too_many_paths', 'write_failed'] as const satisfies readonly ThreadMockSkipReason[];

export function isRetryableMockSkip(reason: string | null): boolean {
  return (RETRYABLE_MOCK_SKIP_REASONS as readonly (string | null)[]).includes(reason);
}
