/**
 * The secret value store contract against a real OpenBao (KV version 2 at mount `secret`, the dev server's
 * default). Needs no database. Skips unless both variables below are set.
 */
import { OpenBaoSecretValueStore } from '../../../../src/fleet/secrets/store/openbao-secret-value-store';
import { describeSecretValueStoreContract } from '../../../../src/fleet/secrets/store/test-helpers/secret-value-store.contract';

const address = process.env.KODA_OPENBAO_TEST_ADDR;
const token = process.env.KODA_OPENBAO_TEST_TOKEN;

if (address && token) {
  const written = new Set<string>();

  class RecordingStore extends OpenBaoSecretValueStore {
    async put(key: string, value: string): Promise<void> {
      await super.put(key, value);
      written.add(key);
    }
  }

  const makeStore = () => new RecordingStore({ id: 'bao', address, mount: 'secret', readToken: async () => token });

  describe('OpenBaoSecretValueStore against a real server', () => {
    afterAll(async () => {
      const store = makeStore();
      for (const key of written) await store.delete(key);
    });

    describeSecretValueStoreContract('openbao', makeStore);
  });
} else {
  describe.skip('openbao contract (skipped: set KODA_OPENBAO_TEST_ADDR and KODA_OPENBAO_TEST_TOKEN)', () => {
    it('runs the secret value store contract against a real server', () => undefined);
  });
}
