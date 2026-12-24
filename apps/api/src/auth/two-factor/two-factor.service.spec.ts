import { type IAuditStorage } from '@nathapp/nestjs-audit';
import { type ITransactionManager } from '@nathapp/nestjs-data';
import { OtpLibTwoFactorAuthProvider, TwoFactorType } from '@nathapp/nestjs-auth-2fa';
import { TwoFactorInvalidException, TwoFactorUnavailableException } from '@nathapp/nestjs-common';
import { authenticator } from 'otplib';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { encryptToken } from '../../common/utils/encryption.util';
import { ITwoFactorConfig } from '../../config/two-factor.config';
import { InstanceSecurityService } from './instance-security.service';
import { PrismaTwoFactorRepository } from './prisma-two-factor.repository';
import { RecoveryCodeService } from './recovery-code.service';
import { TwoFactorService } from './two-factor.service';

/**
 * account-2fa US-003 — the refusals and the audit of completing an enrollment.
 *
 * The happy path runs through the booted API (`test/integration/auth/two-factor-enable.integration.spec.ts`);
 * what needs a unit-level test is the order of the refusals and the failures an integration test cannot
 * stage without breaking the app: a verification that throws (a replay-store failure) must propagate
 * instead of turning into a 403, a conditional write that changed no row must answer 409 before any code
 * is replaced, and a pending secret this server cannot decrypt must fail closed.
 *
 * The provider is the library's real TOTP provider — the service refuses anything else — with replay
 * protection off, so this spec writes no claims another spec's verification could then refuse.
 */

const MASTER_KEY = '0123456789abcdef'.repeat(4);
const SECRET = 'JBSWY3DPEHPK3PXP';
const PENDING_ROW = { secretEncrypted: encryptToken(SECRET, MASTER_KEY), enabledAt: null };

/** The code an authenticator shows for `secret` right now. */
const currentCode = (secret: string = SECRET): string => authenticator.generate(secret);

/** A code from three steps ahead: outside the ±1 window the module verifies over. */
const outOfWindowCode = (secret: string = SECRET): string =>
  authenticator.clone({ epoch: Date.now() + 3 * 30_000 }).generate(secret);

interface RepoStub {
  findSetting: ReturnType<typeof vi.fn>;
  enablePendingSetting: ReturnType<typeof vi.fn>;
  countUnusedRecoveryCodes: ReturnType<typeof vi.fn>;
  lockUser: ReturnType<typeof vi.fn>;
  lockEnabledFactor: ReturnType<typeof vi.fn>;
}

describe('TwoFactorService.enable', () => {
  let repo: RepoStub;
  let recoveryCodes: { replace: ReturnType<typeof vi.fn> };
  let storage: { record: ReturnType<typeof vi.fn> };
  let provider: OtpLibTwoFactorAuthProvider;
  let config: ITwoFactorConfig;
  let service: TwoFactorService;

  /** The service under test; `config` is read at call time, so a case can swap it before building. */
  const build = (): TwoFactorService =>
    new TwoFactorService(
      repo as unknown as PrismaTwoFactorRepository,
      recoveryCodes as unknown as RecoveryCodeService,
      new AuditRecorder(
        storage as unknown as IAuditStorage,
        {
          run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
          isInTransaction: () => true,
          getClient: () => ({}),
        } as unknown as ITransactionManager,
      ),
      config,
      // US-007: the instance setting `status` reports; `enable` never reads it.
      { requireTwoFactor: async () => false } as unknown as InstanceSecurityService,
      provider,
    );

  beforeEach(() => {
    repo = {
      findSetting: vi.fn(async () => PENDING_ROW),
      enablePendingSetting: vi.fn(async () => 1),
      countUnusedRecoveryCodes: vi.fn(async () => 0),
      lockUser: vi.fn(async () => undefined),
      lockEnabledFactor: vi.fn(async () => true),
    };
    recoveryCodes = { replace: vi.fn(async () => ['AAAAA-BBBBB', 'CCCCC-DDDDD']) };
    storage = { record: vi.fn(async () => undefined) };
    provider = new OtpLibTwoFactorAuthProvider({ type: TwoFactorType.TOTP, issuer: 'Koda', window: 1, replayProtection: false });
    config = { encryptionKey: MASTER_KEY };
    service = build();
  });

  it('B7: an activation locks the account row before it updates the factor', async () => {
    await service.enable('u1', currentCode());

    // Branch fix B7: the enrollment at sign-in holds this same user lock while it calls `enable`, and the
    // account page's enable reaches the same method — both must take the user row before the factor row,
    // or one holds the factor while its recovery-code insert waits for the user row the other holds.
    expect(repo.lockUser.mock.calls).toEqual([['u1']]);
    expect(repo.lockUser.mock.invocationCallOrder[0]).toBeLessThan(
      repo.enablePendingSetting.mock.invocationCallOrder[0],
    );
    expect(repo.enablePendingSetting.mock.invocationCallOrder[0]).toBeLessThan(
      recoveryCodes.replace.mock.invocationCallOrder[0],
    );
  });

  it('AC-1: a valid code answers the codes `replace` produced', async () => {
    const result = await service.enable('u1', currentCode());

    expect(result).toEqual({ recoveryCodes: ['AAAAA-BBBBB', 'CCCCC-DDDDD'] });
    // The verified secret travels with the activation, so a replaced pending secret cannot be enabled (B3).
    expect(repo.enablePendingSetting.mock.calls).toEqual([['u1', PENDING_ROW.secretEncrypted]]);
    expect(recoveryCodes.replace.mock.calls).toEqual([['u1']]);
  });

  it('AC-10: the enable records the manage entry for the account, after the writes', async () => {
    await service.enable('u1', currentCode());

    expect(storage.record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: 'auth.twoFactor.manage',
        resource: 'user',
        resourceId: 'u1',
        metadata: expect.objectContaining({ projectId: null, summary: 'two-factor enabled' }),
      }),
    );
    // Recorded last, so a failed write records nothing rather than an entry for a change that rolled back.
    expect(storage.record.mock.invocationCallOrder[0]).toBeGreaterThan(
      repo.enablePendingSetting.mock.invocationCallOrder[0],
    );
    expect(storage.record.mock.invocationCallOrder[0]).toBeGreaterThan(
      recoveryCodes.replace.mock.invocationCallOrder[0],
    );
  });

  it('AC-6: no pending row answers 409 twoFactorNotSetUp and verifies nothing', async () => {
    repo.findSetting.mockResolvedValueOnce(null);

    await expect(service.enable('u1', '123456')).rejects.toMatchObject({ httpStatus: 409 });
    expect(repo.enablePendingSetting).not.toHaveBeenCalled();
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
  });

  it('AC-7: a row whose enrollment completed answers 409 twoFactorAlreadyEnabled', async () => {
    repo.findSetting.mockResolvedValueOnce({ ...PENDING_ROW, enabledAt: new Date() });

    await expect(service.enable('u1', '123456')).rejects.toBeInstanceOf(ConflictAppException);
    expect(repo.enablePendingSetting).not.toHaveBeenCalled();
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
  });

  it('AC-5: a code outside the window answers TwoFactorInvalidException and writes nothing', async () => {
    await expect(service.enable('u1', outOfWindowCode())).rejects.toBeInstanceOf(TwoFactorInvalidException);

    expect(repo.enablePendingSetting).not.toHaveBeenCalled();
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
    expect(storage.record).not.toHaveBeenCalled();
  });

  it('a verification that throws answers 503/40009 instead of 403 (#572)', async () => {
    vi.spyOn(provider, 'verify').mockImplementation(() => {
      throw new Error('replay store unavailable');
    });

    const failure = service.enable('u1', '123456');
    await expect(failure).rejects.toBeInstanceOf(TwoFactorUnavailableException);
    await expect(failure).rejects.not.toBeInstanceOf(TwoFactorInvalidException);
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
  });

  it('a verification that rejects answers 503/40009 (#572)', async () => {
    vi.spyOn(provider, 'verify').mockRejectedValue(new Error('replay store unavailable'));

    await expect(service.enable('u1', '123456')).rejects.toBeInstanceOf(TwoFactorUnavailableException);
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
  });

  it('a missing code answers 403 without asking the provider', async () => {
    const verify = vi.spyOn(provider, 'verify');

    await expect(service.enable('u1', undefined)).rejects.toBeInstanceOf(TwoFactorInvalidException);

    // An empty string would be compared as `000000`, so it must never reach `verify`.
    expect(verify).not.toHaveBeenCalled();
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
  });

  it('AC-8: a conditional write that changed no row answers 409 and leaves the codes alone', async () => {
    repo.enablePendingSetting.mockResolvedValueOnce(0);

    await expect(service.enable('u1', currentCode())).rejects.toBeInstanceOf(ConflictAppException);
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
    expect(storage.record).not.toHaveBeenCalled();
  });

  it('B3: a pending secret replaced after verification is not activated and issues no codes', async () => {
    // The code was verified against the secret this row held; a second setup has since replaced it.
    repo.findSetting
      .mockResolvedValueOnce(PENDING_ROW)
      .mockResolvedValueOnce({ ...PENDING_ROW, secretEncrypted: encryptToken(authenticator.generateSecret(), MASTER_KEY) });
    repo.enablePendingSetting.mockResolvedValueOnce(0);

    await expect(service.enable('u1', currentCode())).rejects.toMatchObject({
      httpStatus: 409,
      prefix: 'auth.twoFactorNotSetUp',
    });
    // The activation carries the very secret the code proved, which is why it matched no row.
    expect(repo.enablePendingSetting.mock.calls).toEqual([['u1', PENDING_ROW.secretEncrypted]]);
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
    expect(storage.record).not.toHaveBeenCalled();
  });

  it('B3: a concurrent enable that won answers 409 twoFactorAlreadyEnabled without codes', async () => {
    repo.findSetting
      .mockResolvedValueOnce(PENDING_ROW)
      .mockResolvedValueOnce({ ...PENDING_ROW, enabledAt: new Date() });
    repo.enablePendingSetting.mockResolvedValueOnce(0);

    await expect(service.enable('u1', currentCode())).rejects.toMatchObject({
      httpStatus: 409,
      prefix: 'auth.twoFactorAlreadyEnabled',
    });
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
  });

  it('B5: a regeneration locks the account row before the enabled factor, then replaces the codes', async () => {
    await service.regenerateRecoveryCodes('u1');

    expect(repo.lockUser.mock.calls).toEqual([['u1']]);
    expect(repo.lockEnabledFactor.mock.calls).toEqual([['u1']]);
    // User row, then factor row: the order a reset and the sign-in fence take, so the recovery-code
    // insert's key-share lock on the user row cannot close a deadlock cycle (branch fix B5).
    expect(repo.lockUser.mock.invocationCallOrder[0]).toBeLessThan(
      repo.lockEnabledFactor.mock.invocationCallOrder[0],
    );
    expect(repo.lockEnabledFactor.mock.invocationCallOrder[0]).toBeLessThan(
      recoveryCodes.replace.mock.invocationCallOrder[0],
    );
    expect(recoveryCodes.replace).toHaveBeenCalledWith('u1', undefined);
  });

  it('B5: a regeneration whose factor is gone replaces nothing', async () => {
    repo.lockEnabledFactor.mockResolvedValueOnce(false);

    await expect(service.regenerateRecoveryCodes('u1')).rejects.toMatchObject({
      httpStatus: 409,
      prefix: 'auth.twoFactorNotSetUp',
    });
    expect(recoveryCodes.replace).not.toHaveBeenCalled();
    expect(storage.record).not.toHaveBeenCalled();
  });

  it('fails closed with 503 when the server cannot decrypt the pending secret', async () => {
    config = { encryptionKey: undefined };

    await expect(build().enable('u1', '123456')).rejects.toMatchObject({ httpStatus: 503 });
    expect(repo.enablePendingSetting).not.toHaveBeenCalled();
  });
});
