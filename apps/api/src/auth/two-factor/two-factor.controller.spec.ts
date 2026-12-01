import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { AuthException, JsonResponse } from '@nathapp/nestjs-common';
import { IS_PUBLIC_KEY } from '@nathapp/nestjs-auth';
import { TwoFactorController } from './two-factor.controller';
import type { TwoFactorEnableDto, TwoFactorSetupDto, TwoFactorStatusDto } from './dto/two-factor.dto';
import type { TwoFactorService } from './two-factor.service';
import { CurrentPasswordGuard } from './current-password.guard';
import { TwoFactorCodeGuard } from './two-factor-code.guard';
import { REQUIRES_METADATA } from '../../permissions/requires.decorator';
import { RequiresGuard } from '../../permissions/requires.guard';
import { AUTH_LOGIN_LIMIT, AUTH_LOGIN_TTL_MS } from '../auth-throttle';
import type { KodaPrincipal } from '../principal/koda-principal.types';

/**
 * account-2fa US-002 — the account 2FA routes' contract.
 *
 * The controller has one dependency and no Nest lifecycle, so it is instantiated directly and the
 * decorator metadata is read back the way `RequiresGuard`, the permission contract walker and
 * `DefaultThrottlerGuard` read it (the same shape `password-reset.controller.spec.ts` uses).
 */
describe('TwoFactorController', () => {
  const LIMIT_KEY = 'THROTTLER:LIMITdefault';
  const TTL_KEY = 'THROTTLER:TTLdefault';
  const reflector = new Reflector();

  const user = { actorType: 'user', id: 'u1', email: 'u1@example.test', sessionId: 's1' } as KodaPrincipal;
  const agent = { actorType: 'agent', id: 'a1', slug: 'a1', status: 'ACTIVE' } as KodaPrincipal;

  let twoFactor: {
    status: ReturnType<typeof vi.fn>;
    setup: ReturnType<typeof vi.fn>;
    enable: ReturnType<typeof vi.fn>;
    regenerateRecoveryCodes: ReturnType<typeof vi.fn>;
    disable: ReturnType<typeof vi.fn>;
  };
  let controller: TwoFactorController;

  beforeEach(() => {
    twoFactor = {
      status: vi.fn(async (): Promise<TwoFactorStatusDto> => ({ enabled: false, available: true, recoveryCodesRemaining: 0 })),
      setup: vi.fn(async (): Promise<TwoFactorSetupDto> => ({
        secret: 'AVTXUTQZEFDAEY32D4FA4CTDIBNDSGZKDFRCGGSILRQSULJYGMZA',
        otpauthUrl: 'otpauth://totp/Koda:u1%40example.test?secret=X',
        qrCodeDataUrl: 'data:image/png;base64,AAAA',
      })),
      enable: vi.fn(async (): Promise<TwoFactorEnableDto> => ({ recoveryCodes: ['AAAAA-BBBBB'] })),
      regenerateRecoveryCodes: vi.fn(async (): Promise<TwoFactorEnableDto> => ({ recoveryCodes: ['CCCCC-DDDDD'] })),
      disable: vi.fn(async () => undefined),
    };
    controller = new TwoFactorController(twoFactor as unknown as TwoFactorService);
  });

  it('AC-1 setup: GET /auth/2fa answers the Ok envelope around the service status', async () => {
    const result = await controller.status(user);

    expect(result).toBeInstanceOf(JsonResponse);
    expect(result.data).toEqual({ enabled: false, available: true, recoveryCodesRemaining: 0 });
    expect(twoFactor.status.mock.calls).toEqual([['u1']]);
  });

  it('AC-3 setup: POST /auth/2fa/setup answers the Ok envelope around the service setup', async () => {
    const result = await controller.setup(user, { password: 'secret' });

    expect(result).toBeInstanceOf(JsonResponse);
    expect(result.data).toMatchObject({ secret: expect.any(String) });
    expect(twoFactor.setup.mock.calls).toEqual([['u1', 'u1@example.test']]);
  });

  it('refuses an agent principal on both routes with the auth 401', async () => {
    await expect(controller.status(agent)).rejects.toBeInstanceOf(AuthException);
    await expect(controller.setup(agent, { password: 'secret' })).rejects.toBeInstanceOf(AuthException);
    expect(twoFactor.status).not.toHaveBeenCalled();
    expect(twoFactor.setup).not.toHaveBeenCalled();
  });

  it('refuses a user token without a session on both routes with the auth 401', async () => {
    const sessionless = { actorType: 'user', id: 'u1', email: 'u1@example.test' } as KodaPrincipal;

    await expect(controller.status(sessionless)).rejects.toBeInstanceOf(AuthException);
    await expect(controller.setup(sessionless, { password: 'secret' })).rejects.toBeInstanceOf(AuthException);
  });

  it('declares the implicit read key on GET behind RequiresGuard', () => {
    const handler = TwoFactorController.prototype.status as unknown as object;

    expect(reflector.get(REQUIRES_METADATA, handler)).toEqual({
      keys: ['auth.twoFactor.read'], mode: 'all', enforcedBy: 'guard',
    });
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(RequiresGuard);
    // An own-account key needs a principal: none of the routes is public.
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
  });

  it('declares the implicit manage key on setup behind RequiresGuard and CurrentPasswordGuard', () => {
    const handler = TwoFactorController.prototype.setup as unknown as object;

    expect(reflector.get(REQUIRES_METADATA, handler)).toEqual({
      keys: ['auth.twoFactor.manage'], mode: 'all', enforcedBy: 'guard',
    });
    const guards = Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[];
    expect(guards).toContain(RequiresGuard);
    expect(guards).toContain(CurrentPasswordGuard);
    // The password guard owns the password check; the handler must not repeat it.
    expect(guards.indexOf(RequiresGuard)).toBeLessThan(guards.indexOf(CurrentPasswordGuard));
  });

  it('declares the implicit manage key on enable behind RequiresGuard only', () => {
    const handler = TwoFactorController.prototype.enable as unknown as object;

    expect(reflector.get(REQUIRES_METADATA, handler)).toEqual({
      keys: ['auth.twoFactor.manage'], mode: 'all', enforcedBy: 'guard',
    });
    const guards = Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[];
    expect(guards).toContain(RequiresGuard);
    // Completing the enrollment presents the pending secret's code, not the password: no step-up guard.
    expect(guards).not.toContain(CurrentPasswordGuard);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
  });

  it('enable: POST /auth/2fa/enable answers the Ok envelope around the service enable', async () => {
    const result = await controller.enable(user, { '2fa': '123456' });

    expect(result).toBeInstanceOf(JsonResponse);
    expect(result.data).toEqual({ recoveryCodes: ['AAAAA-BBBBB'] });
    expect(twoFactor.enable.mock.calls).toEqual([['u1', '123456']]);
  });

  it('enable: refuses an agent principal and a session-less token with the auth 401', async () => {
    const sessionless = { actorType: 'user', id: 'u1', email: 'u1@example.test' } as KodaPrincipal;

    await expect(controller.enable(agent, { '2fa': '123456' })).rejects.toBeInstanceOf(AuthException);
    await expect(controller.enable(sessionless, { '2fa': '123456' })).rejects.toBeInstanceOf(AuthException);
    expect(twoFactor.enable).not.toHaveBeenCalled();
  });

  it('AC-11: enable carries the login throttle limit and window', () => {
    const handler = TwoFactorController.prototype.enable as unknown as object;

    expect(Reflect.getMetadata(LIMIT_KEY, handler)).toBe(AUTH_LOGIN_LIMIT);
    expect(Reflect.getMetadata(TTL_KEY, handler)).toBe(AUTH_LOGIN_TTL_MS);
  });

  it('AC-12: setup carries the login throttle limit and window', () => {
    const handler = TwoFactorController.prototype.setup as unknown as object;

    expect(Reflect.getMetadata(LIMIT_KEY, handler)).toBe(AUTH_LOGIN_LIMIT);
    expect(Reflect.getMetadata(TTL_KEY, handler)).toBe(AUTH_LOGIN_TTL_MS);
    // No class-level throttle: GET is a read and only the POST is limited.
    expect(Reflect.getMetadata(LIMIT_KEY, TwoFactorController)).toBeUndefined();
  });

  it('AC-9: disable carries the login throttle limit and window', () => {
    const handler = TwoFactorController.prototype.disable as unknown as object;

    expect(Reflect.getMetadata(LIMIT_KEY, handler)).toBe(AUTH_LOGIN_LIMIT);
    expect(Reflect.getMetadata(TTL_KEY, handler)).toBe(AUTH_LOGIN_TTL_MS);
  });

  it('disable: carries the manage key, ordered password and factor guards, and returns an empty envelope', async () => {
    const handler = TwoFactorController.prototype.disable as unknown as object;
    expect(reflector.get(REQUIRES_METADATA, handler)).toEqual({ keys: ['auth.twoFactor.manage'], mode: 'all', enforcedBy: 'guard' });
    const guards = Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[];
    expect(guards).toEqual([RequiresGuard, CurrentPasswordGuard, TwoFactorCodeGuard]);
    expect(Reflect.getMetadata('__httpCode__', handler)).toBe(200);

    const result = await controller.disable(user, { password: 'secret', '2fa': '123456' });
    expect(result).toBeInstanceOf(JsonResponse);
    expect(result.data).toEqual({});
    expect(twoFactor.disable).toHaveBeenCalledExactlyOnceWith('u1');
  });

  it('answers 200 on both routes', () => {
    for (const handler of [
      TwoFactorController.prototype.status,
      TwoFactorController.prototype.setup,
      TwoFactorController.prototype.enable,
    ] as unknown as object[]) {
      expect(Reflect.getMetadata('__httpCode__', handler)).toBe(200);
    }
  });

  it('AC-14: POST /auth/2fa/recovery-codes carries the login throttle limit and window', () => {
    const handler = TwoFactorController.prototype.regenerateRecoveryCodes as unknown as object;

    expect(Reflect.getMetadata(LIMIT_KEY, handler)).toBe(AUTH_LOGIN_LIMIT);
    expect(Reflect.getMetadata(TTL_KEY, handler)).toBe(AUTH_LOGIN_TTL_MS);
  });

  it('declares the manage key on recovery codes behind RequiresGuard, CurrentPasswordGuard and TwoFactorCodeGuard in that order', () => {
    const handler = TwoFactorController.prototype.regenerateRecoveryCodes as unknown as object;

    expect(reflector.get(REQUIRES_METADATA, handler)).toEqual({
      keys: ['auth.twoFactor.manage'], mode: 'all', enforcedBy: 'guard',
    });
    const guards = Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[];
    expect(guards).toContain(RequiresGuard);
    expect(guards).toContain(CurrentPasswordGuard);
    expect(guards).toContain(TwoFactorCodeGuard);
    // The password is proved first, so a wrong one never reaches the code guard and never consumes a code.
    expect(guards.indexOf(RequiresGuard)).toBeLessThan(guards.indexOf(CurrentPasswordGuard));
    expect(guards.indexOf(CurrentPasswordGuard)).toBeLessThan(guards.indexOf(TwoFactorCodeGuard));
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata('__httpCode__', handler)).toBe(200);
  });

  it('recovery codes: POST /auth/2fa/recovery-codes answers the Ok envelope around the new codes', async () => {
    const result = await controller.regenerateRecoveryCodes(user, { password: 'secret', '2fa': '123456' });

    expect(result).toBeInstanceOf(JsonResponse);
    expect(result.data).toEqual({ recoveryCodes: ['CCCCC-DDDDD'] });
    expect(twoFactor.regenerateRecoveryCodes.mock.calls).toEqual([['u1', undefined]]);
  });

  it('recovery codes: passes the presented recovery code on, so its consumed row can be kept', async () => {
    await controller.regenerateRecoveryCodes(user, { password: 'secret', recoveryCode: 'ABCDE-FGHIJ' });

    expect(twoFactor.regenerateRecoveryCodes.mock.calls).toEqual([['u1', 'ABCDE-FGHIJ']]);
  });

  it('recovery codes: refuses an agent principal and a session-less token with the auth 401', async () => {
    const sessionless = { actorType: 'user', id: 'u1', email: 'u1@example.test' } as KodaPrincipal;

    await expect(controller.regenerateRecoveryCodes(agent, { password: 'secret' })).rejects.toBeInstanceOf(AuthException);
    await expect(controller.regenerateRecoveryCodes(sessionless, { password: 'secret' })).rejects.toBeInstanceOf(AuthException);
    expect(twoFactor.regenerateRecoveryCodes).not.toHaveBeenCalled();
  });
});
