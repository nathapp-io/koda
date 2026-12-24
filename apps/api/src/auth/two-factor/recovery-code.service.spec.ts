import { createHash } from 'node:crypto';
import type { IPrincipal } from '@nathapp/nestjs-auth';
import * as twoFactorCore from '@nathapp/nestjs-auth-2fa';
import { currentContext, type ActionContext } from '../../action-context/action-context';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import type { BookkeepingReason } from '../../action-context/audit-coverage.reasons';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';
import { RecoveryCodeService } from './recovery-code.service';
import { hashRecoveryCode } from '@nathapp/nestjs-auth-2fa';

/**
 * two-factor-core-guard US-002 — the library's helper is *wrapped*, not replaced: it answers the same
 * sha256 hex, but the wrap is observable, so a test can tell the library helper from the app's own copy of
 * it. Nothing else about the package changes for this spec.
 */
vi.mock('@nathapp/nestjs-auth-2fa', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nathapp/nestjs-auth-2fa')>();
  return { ...actual, hashRecoveryCode: vi.fn((code: string) => actual.hashRecoveryCode(code)) };
});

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
    consumeRecoveryCode: ReturnType<typeof vi.fn>;
    countUnusedRecoveryCodes: ReturnType<typeof vi.fn>;
  };
  let service: RecoveryCodeService;

  beforeEach(() => {
    repo = {
      replaceRecoveryCodes: vi.fn(async () => undefined),
      consumeRecoveryCode: vi.fn(async () => true),
      countUnusedRecoveryCodes: vi.fn(async () => 0),
    };
    service = new RecoveryCodeService(repo as unknown as PrismaTwoFactorRepository);
  });

  it('stores the hashes of the ten codes it returns, for the user it was given', async () => {
    const codes = await service.replace('u1');

    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    // Nothing is preserved on the enable path (US-003): the replacement is blanket.
    expect(repo.replaceRecoveryCodes.mock.calls).toEqual([['u1', codes.map((code) => hashRecoveryCode(code)), undefined]]);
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

  it('AC-7 regenerate: hands the authorizing code’s hash to the repository so its consumed row survives', async () => {
    const authorizing = 'ABCDE-FGHIJ';

    const codes = await service.replace('u1', hashRecoveryCode(authorizing));

    expect(codes).toHaveLength(10);
    expect(repo.replaceRecoveryCodes.mock.calls).toEqual([
      ['u1', codes.map((code) => hashRecoveryCode(code)), hashRecoveryCode(authorizing)],
    ]);
  });

  /**
   * two-factor-core-guard US-002 — `replace` draws and hashes with the library's helpers now, so the set a
   * client is handed is the set the library would hand it and every stored row is the library's hash.
   */
  it('AC-4: replaces the set with ten distinct codes of the printed shape', async () => {
    const codes = await service.replace('u1');

    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
  });

  it('AC-4: stores the library hash of each returned code, in the order it returned them', async () => {
    const codes = await service.replace('u1');

    expect(repo.replaceRecoveryCodes.mock.calls).toEqual([
      ['u1', codes.map((code) => twoFactorCore.hashRecoveryCode(code)), undefined],
    ]);
  });

  it('AC-4: hashes through the library helper, once per code', async () => {
    const hashSpy = vi.mocked(twoFactorCore.hashRecoveryCode);
    hashSpy.mockClear();

    const codes = await service.replace('u1');

    expect(hashSpy.mock.calls.map(([code]) => code)).toEqual(codes);
  });
});

/**
 * two-factor-core-guard US-002 — the recovery store the library's force guard calls.
 *
 * `consume(user, code)` is the core `TwoFactorRecoveryStore` method: the principal is the guard's, not a
 * bare id, and the call opens the action context a guard has none of (guards run before the interceptor
 * that opens the request's) and the bookkeeping reason a verification writes under. The hash stays the
 * one an earlier set stored, so existing codes keep verifying.
 */
describe('RecoveryCodeService.consume', () => {
  let repo: {
    replaceRecoveryCodes: ReturnType<typeof vi.fn>;
    consumeRecoveryCode: ReturnType<typeof vi.fn>;
    countUnusedRecoveryCodes: ReturnType<typeof vi.fn>;
  };
  let service: RecoveryCodeService;

  beforeEach(() => {
    repo = {
      replaceRecoveryCodes: vi.fn(async () => undefined),
      consumeRecoveryCode: vi.fn(async () => true),
      countUnusedRecoveryCodes: vi.fn(async () => 0),
    };
    service = new RecoveryCodeService(repo as unknown as PrismaTwoFactorRepository);
  });

  it('AC-1: spends the sha256 hex of the normalized code, for the principal’s user id', async () => {
    await service.consume({ id: 'u1' } as IPrincipal, 'abcde fghij');

    expect(repo.consumeRecoveryCode.mock.calls).toEqual([
      ['u1', createHash('sha256').update('ABCDEFGHIJ').digest('hex')],
    ]);
  });

  it('AC-1: resolves the boolean the repository answered', async () => {
    repo.consumeRecoveryCode.mockResolvedValueOnce(false);
    await expect(service.consume({ id: 'u1' } as IPrincipal, 'abcde fghij')).resolves.toBe(false);

    repo.consumeRecoveryCode.mockResolvedValueOnce(true);
    await expect(service.consume({ id: 'u1' } as IPrincipal, 'abcde fghij')).resolves.toBe(true);
  });

  it('AC-2: spends the code inside the user’s action context, from the rest entry point', async () => {
    let seen: ActionContext | undefined;
    repo.consumeRecoveryCode.mockImplementationOnce(async () => {
      seen = currentContext();
      return true;
    });

    await service.consume({ id: 'u1' } as IPrincipal, 'ABCDE-FGHIJ');

    expect(seen).toMatchObject({ actor: { type: 'USER', id: 'u1' }, origin: 'rest' });
  });

  it('AC-2: spends the code under the auth.two-factor-verify bookkeeping reason', async () => {
    let seen: BookkeepingReason | undefined;
    repo.consumeRecoveryCode.mockImplementationOnce(async () => {
      seen = currentBookkeepingReason();
      return true;
    });

    await service.consume({ id: 'u1' } as IPrincipal, 'ABCDE-FGHIJ');

    // The consume is bookkeeping, not an audited action: the reason keeps it out of the scope tally.
    expect(seen).toBe('auth.two-factor-verify');
  });

  it('AC-3: answers false for a principal with no id, without touching the repository', async () => {
    await expect(service.consume({ id: undefined } as unknown as IPrincipal, 'ABCDE-FGHIJ')).resolves.toBe(false);

    expect(repo.consumeRecoveryCode).not.toHaveBeenCalled();
  });

  it('never hands the repository a plaintext code', async () => {
    await service.consume({ id: 'u1' } as IPrincipal, 'ABCDE-FGHIJ');

    const [, stored] = repo.consumeRecoveryCode.mock.calls[0] as [string, string];
    expect(stored).not.toBe('ABCDE-FGHIJ');
    expect(stored).toMatch(/^[a-f0-9]{64}$/);
  });

  it('answers false when the code was already used, unknown, or another user’s', async () => {
    repo.consumeRecoveryCode.mockResolvedValueOnce(false);

    await expect(service.consume({ id: 'u1' } as IPrincipal, 'ABCDE-FGHIJ')).resolves.toBe(false);
  });

  it('propagates a failed write instead of reporting a consumed code', async () => {
    repo.consumeRecoveryCode.mockRejectedValueOnce(new Error('dead connection'));

    await expect(service.consume({ id: 'u1' } as IPrincipal, 'ABCDE-FGHIJ')).rejects.toThrow('dead connection');
  });
});
