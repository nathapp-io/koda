import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NathApplication } from '@nathapp/nestjs-app';
import { startFakeOpenBao, type FakeOpenBao } from '../../src/fleet/secrets/store/test-helpers/fake-openbao';
import { bootHttpApp } from './http-app';

export const SECRET_STORES_ENV = 'KODA_SECRET_STORES';

/** The full API booted with one OpenBao store, `bao`, bound to the low and standard levels. */
export interface SecretStoreApp {
  app: NathApplication;
  fake: FakeOpenBao;
  /** The file the store reads its token from, for specs that assert it is never answered. */
  tokenFile: string;
  close(): Promise<void>;
}

/**
 * Starts the in-process OpenBao, writes its token file and boots the app against it. The variable is
 * set for the boot only. The caller resets the database first.
 */
export async function bootSecretStoreApp(): Promise<SecretStoreApp> {
  const fake = await startFakeOpenBao();
  const tokenDir = mkdtempSync(join(tmpdir(), 'koda-bao-token-'));
  const release = async () => {
    await fake.close();
    rmSync(tokenDir, { recursive: true, force: true });
  };
  const tokenFile = join(tokenDir, 'token');
  const previous = process.env[SECRET_STORES_ENV];
  try {
    writeFileSync(tokenFile, fake.token, { mode: 0o600 });
    process.env[SECRET_STORES_ENV] = JSON.stringify({
      stores: { bao: { kind: 'openbao', address: fake.address, mount: 'everyday', tokenFile } },
      bindings: { low: 'bao', standard: 'bao' },
    });
    const app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    return {
      app,
      fake,
      tokenFile,
      close: async () => {
        try {
          await app.close();
        } finally {
          await release();
        }
      },
    };
  } catch (error) {
    await release();
    throw error;
  } finally {
    if (previous === undefined) delete process.env[SECRET_STORES_ENV];
    else process.env[SECRET_STORES_ENV] = previous;
  }
}
