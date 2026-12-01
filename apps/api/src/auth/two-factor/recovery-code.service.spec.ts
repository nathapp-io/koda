import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';
import { RecoveryCodeService } from './recovery-code.service';
import { hashRecoveryCode } from './recovery-codes';

/**
 * account-2fa US-003 — the plaintext/hash split of `replace`.
 *
 * The service is the only place that holds a recovery code in the clear: what it hands the repository is
 * the sha256 of each code, so a stored row never opens back to something a user could type. The write
 * belongs to the caller's transaction (the enable path audits it with it), so the service opens no
 * transaction of its own — which is what this spec pins.
 */
describe('RecoveryCodeService.replace', () => {
  let repo: {
    replaceRecoveryCodes: ReturnType<typeof vi.fn>;
    countUnusedRecoveryCodes: ReturnType<typeof vi.fn>;
  };
  let service: RecoveryCodeService;

  beforeEach(() => {
    repo = {
      replaceRecoveryCodes: vi.fn(async () => undefined),
      countUnusedRecoveryCodes: vi.fn(async () => 0),
    };
    service = new RecoveryCodeService(repo as unknown as PrismaTwoFactorRepository);
  });

  it('stores the hashes of the ten codes it returns, for the user it was given', async () => {
    const codes = await service.replace('u1');

    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    expect(repo.replaceRecoveryCodes.mock.calls).toEqual([['u1', codes.map(hashRecoveryCode)]]);
  });

  it('never hands the repository a plaintext code', async () => {
    const codes = await service.replace('u1');

    const [, hashes] = repo.replaceRecoveryCodes.mock.calls[0] as [string, string[]];
    for (const code of codes) expect(hashes).not.toContain(code);
  });

  it('answers nothing when the write fails, so no code is printed that was not stored', async () => {
    repo.replaceRecoveryCodes.mockRejectedValueOnce(new Error('unique violation'));

    await expect(service.replace('u1')).rejects.toThrow('unique violation');
  });

  it('draws a fresh set on every call', async () => {
    const first = await service.replace('u1');
    const second = await service.replace('u1');

    expect(second).not.toEqual(first);
  });
});
