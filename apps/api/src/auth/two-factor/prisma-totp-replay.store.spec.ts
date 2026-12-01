import { Prisma } from '../../generated/prisma/client';
import { currentBookkeepingReason, type BookkeepingReason } from '../../action-context/audit-coverage';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';
import { PrismaTotpReplayStore } from './prisma-totp-replay.store';

/**
 * account-2fa US-001 — the replay store's error contract (spec §"Failure Handling").
 *
 * The store is the only place that decides what a failed claim means: a unique violation is "this code
 * step was already used" (false), and every other error propagates so verification fails closed instead
 * of accepting a code the store could not record. The repository is mocked here; the real unique
 * violation against Postgres is covered by `test/integration/auth/two-factor-store.integration.spec.ts`.
 */

/** The error shape a Prisma 7 driver adapter reports for a duplicate primary key on `TotpReplayClaim`. */
function duplicateClaim(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { driverAdapterError: { cause: { constraint: { index: 'TotpReplayClaim_pkey' } } } },
  });
}

describe('PrismaTotpReplayStore', () => {
  const deleteExpiredReplayClaim = vi.fn<() => Promise<number>>();
  const insertReplayClaim = vi.fn<() => Promise<void>>();
  const repo = { deleteExpiredReplayClaim, insertReplayClaim } as unknown as PrismaTwoFactorRepository;
  const store = new PrismaTotpReplayStore(repo);

  beforeEach(() => {
    for (const mock of [deleteExpiredReplayClaim, insertReplayClaim]) {
      mock.mockReset();
    }
    deleteExpiredReplayClaim.mockResolvedValue(0);
    insertReplayClaim.mockResolvedValue(undefined);
  });

  it('AC-8: rejects with the original error when the insert fails with a non-unique-violation error', async () => {
    const boom = new Error('connection terminated unexpectedly');
    insertReplayClaim.mockRejectedValue(boom);

    await expect(store.consume('k1', 60_000)).rejects.toBe(boom);
  });

  it('AC-8: resolves true when the insert succeeds', async () => {
    await expect(store.consume('k1', 60_000)).resolves.toBe(true);
  });

  it('AC-8: resolves false only for a unique violation on the claim key', async () => {
    insertReplayClaim.mockRejectedValue(duplicateClaim());

    await expect(store.consume('k1', 60_000)).resolves.toBe(false);
  });

  it('drops the expired row before it claims the key, with an absolute expiry', async () => {
    const now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

    try {
      await store.consume('k1', 60_000);
    } finally {
      clock.mockRestore();
    }

    expect(deleteExpiredReplayClaim).toHaveBeenCalledWith('k1', new Date(now));
    expect(insertReplayClaim).toHaveBeenCalledWith('k1', new Date(now + 60_000));
    expect(deleteExpiredReplayClaim.mock.invocationCallOrder[0]).toBeLessThan(
      insertReplayClaim.mock.invocationCallOrder[0],
    );
  });

  it('makes the claim under the auth.two-factor-verify bookkeeping reason', async () => {
    let reasonDuringDelete: BookkeepingReason | undefined;
    let reasonDuringInsert: BookkeepingReason | undefined;
    deleteExpiredReplayClaim.mockImplementation(async () => {
      reasonDuringDelete = currentBookkeepingReason();
      return 0;
    });
    insertReplayClaim.mockImplementation(async () => {
      reasonDuringInsert = currentBookkeepingReason();
    });

    await store.consume('k1', 60_000);

    // A verification route writes this row and counts no audit entry, so the reason keeps the scope
    // check from reading it as an unaudited write.
    expect(reasonDuringDelete).toBe('auth.two-factor-verify');
    expect(reasonDuringInsert).toBe('auth.two-factor-verify');
  });
});
