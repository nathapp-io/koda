import { AppException } from '@nathapp/nestjs-common';
import { PrismaService, PrismaTransactionManager } from '@nathapp/nestjs-prisma';
import { TwoFactorType } from '@nathapp/nestjs-auth-2fa';
import type { IPrincipal } from '@nathapp/nestjs-auth';
import { randomUUID } from 'crypto';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { createPgAdapter } from '../../../src/prisma/pg-adapter';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { ITwoFactorConfig } from '../../../src/config/two-factor.config';
import { PrismaTwoFactorRepository } from '../../../src/auth/two-factor/prisma-two-factor.repository';
import { PrismaTotpReplayStore } from '../../../src/auth/two-factor/prisma-totp-replay.store';
import { KodaTwoFactorSettingProvider } from '../../../src/auth/two-factor/koda-two-factor-setting.provider';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';

/**
 * account-2fa US-001 — the replay store and the setting provider against a real PostgreSQL, because the
 * behaviour under test is the database's: a primary-key collision decides a replay, and a stored row is
 * what the setting provider decrypts.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/auth/two-factor-store.integration.spec.ts
 */
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const MASTER_KEY = '0123456789abcdef'.repeat(4);
const SECRET = 'JBSWY3DPEHPK3PXP';

describeIntegration('two-factor store on PostgreSQL', () => {
  let prismaService: PrismaService<PrismaClient>;
  let repo: PrismaTwoFactorRepository;
  let store: PrismaTotpReplayStore;

  const provider = (encryptionKey: string | undefined): KodaTwoFactorSettingProvider =>
    new KodaTwoFactorSettingProvider(repo, { encryptionKey } satisfies ITwoFactorConfig);

  const createUser = async (): Promise<string> =>
    (await prismaService.client.user.create({ data: { email: `${randomUUID()}@k.t`, passwordHash: 'x' } })).id;

  const principal = (id: string): IPrincipal => ({ id }) as IPrincipal;

  beforeAll(async () => {
    await resetDb();
    prismaService = new PrismaService({
      client: PrismaClient,
      clientOptions: { adapter: createPgAdapter(process.env.DATABASE_URL) },
    });
    await prismaService.onModuleInit();
    repo = new PrismaTwoFactorRepository(new PrismaTransactionManager(prismaService.client), prismaService);
    store = new PrismaTotpReplayStore(repo);
  });

  afterAll(async () => {
    await prismaService?.onModuleDestroy();
  });

  // Each test writes the claim it reads: the replay table is keyed by a fixed name, so a leftover row
  // from a sibling test would answer for it.
  beforeEach(async () => {
    await prismaService.client.totpReplayClaim.deleteMany({});
  });

  describe('PrismaTotpReplayStore.consume', () => {
    it('AC-9: resolves true the first time a key is claimed', async () => {
      await expect(store.consume('k1', 60_000)).resolves.toBe(true);

      expect(await prismaService.client.totpReplayClaim.count({ where: { key: 'k1' } })).toBe(1);
    });

    it('AC-10: resolves false for a second claim inside the 60 second window', async () => {
      await expect(store.consume('k1', 60_000)).resolves.toBe(true);

      await expect(store.consume('k1', 60_000)).resolves.toBe(false);
    });

    it('AC-11: resolves true again once the stored claim has expired', async () => {
      await prismaService.client.totpReplayClaim.create({
        data: { key: 'k2', expiresAt: new Date(Date.now() - 1_000) },
      });

      await expect(store.consume('k2', 60_000)).resolves.toBe(true);

      const row = await prismaService.client.totpReplayClaim.findUniqueOrThrow({ where: { key: 'k2' } });
      expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now());
    });

    it('AC-12: exactly one of two concurrent claims on the same key wins', async () => {
      const results = await Promise.all([store.consume('k3', 60_000), store.consume('k3', 60_000)]);

      expect(results.filter((claimed) => claimed)).toHaveLength(1);
      expect(results.filter((claimed) => !claimed)).toHaveLength(1);
    });
  });

  describe('KodaTwoFactorSettingProvider.getTwoFactorSettings', () => {
    it('AC-13: resolves [] for a user with no UserTwoFactor row', async () => {
      const userId = await createUser();

      await expect(provider(MASTER_KEY).getTwoFactorSettings(principal(userId))).resolves.toEqual([]);
    });

    it('AC-14: resolves the decrypted TOTP setting of an enabled row', async () => {
      const userId = await createUser();
      await prismaService.client.userTwoFactor.create({
        data: {
          userId,
          secretEncrypted: encryptToken(SECRET, MASTER_KEY),
          enabledAt: new Date('2026-12-01T00:00:00Z'),
        },
      });

      await expect(provider(MASTER_KEY).getTwoFactorSettings(principal(userId))).resolves.toEqual([
        { type: TwoFactorType.TOTP, isSet: true, context: { secret: SECRET } },
      ]);
    });

    it('AC-14: reports isSet false for a pending setup (enabledAt null)', async () => {
      const userId = await createUser();
      await prismaService.client.userTwoFactor.create({
        data: { userId, secretEncrypted: encryptToken(SECRET, MASTER_KEY) },
      });

      await expect(provider(MASTER_KEY).getTwoFactorSettings(principal(userId))).resolves.toEqual([
        { type: TwoFactorType.TOTP, isSet: false, context: { secret: SECRET } },
      ]);
    });

    it('AC-15: rejects with 503 auth.twoFactorUnavailable when the key is unset and a row exists', async () => {
      const userId = await createUser();
      await prismaService.client.userTwoFactor.create({
        data: { userId, secretEncrypted: encryptToken(SECRET, MASTER_KEY), enabledAt: new Date() },
      });

      const failure = await provider(undefined)
        .getTwoFactorSettings(principal(userId))
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(AppException);
      expect((failure as AppException).getStatus()).toBe(503);
      expect((failure as AppException).prefix).toBe('auth.twoFactorUnavailable');
    });
  });
});
