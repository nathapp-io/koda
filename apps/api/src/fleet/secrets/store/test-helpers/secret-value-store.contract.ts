import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SecretValueStore } from '../secret-value-store';

/** A key of a different prefix per case, so a store that outlives the run keeps cases apart. */
const freshPrefix = (): string => `contract/${randomUUID()}`;

/** The behaviour every `SecretValueStore` adapter must have. */
export function describeSecretValueStoreContract(
  name: string,
  makeStore: () => Promise<SecretValueStore> | SecretValueStore,
): void {
  describe(`SecretValueStore contract: ${name}`, () => {
    it('kind is a non-empty string', async () => {
      const store = await makeStore();

      expect(typeof store.kind).toBe('string');
      expect(store.kind.length).toBeGreaterThan(0);
    });

    it('put then get returns the value', async () => {
      const store = await makeStore();
      const key = `${freshPrefix()}/value`;
      const value = 's3cr3t value\nwith newline and unicode \u00e9';

      await store.put(key, value);

      await expect(store.get(key)).resolves.toBe(value);
    });

    it('get of an absent key answers null', async () => {
      const store = await makeStore();

      await expect(store.get(`${freshPrefix()}/absent`)).resolves.toBeNull();
    });

    it('put on an existing key overwrites', async () => {
      const store = await makeStore();
      const key = `${freshPrefix()}/value`;

      await store.put(key, 'first');
      await store.put(key, 'second');

      await expect(store.get(key)).resolves.toBe('second');
    });

    it('delete removes the value, and deleting again does not throw', async () => {
      const store = await makeStore();
      const key = `${freshPrefix()}/value`;
      await store.put(key, 'value');

      await store.delete(key);

      await expect(store.get(key)).resolves.toBeNull();
      await expect(store.delete(key)).resolves.toBeUndefined();
    });

    it('a key with a slash path round-trips', async () => {
      const store = await makeStore();
      const key = `${freshPrefix()}/low/abc123/1-9f8e7d6c`;

      await store.put(key, 'value');

      await expect(store.get(key)).resolves.toBe('value');
    });

    it.each(['../x', 'A', ''])(
      'a key outside SECRET_STORE_KEY_PATTERN is refused with a plain Error before any call: "%s"',
      async (key) => {
        const store = await makeStore();

        for (const call of [() => store.put(key, 'value'), () => store.get(key), () => store.delete(key)]) {
          const error: unknown = await call().then(
            () => undefined,
            (reason: unknown) => reason,
          );

          expect(error).toBeInstanceOf(Error);
          expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
          expect((error as Error).message).toBe('invalid secret store key');
        }
      },
    );

    it('a value of 16384 characters round-trips', async () => {
      const store = await makeStore();
      const key = `${freshPrefix()}/large`;
      const value = 'x'.repeat(16384);

      await store.put(key, value);

      await expect(store.get(key)).resolves.toBe(value);
    });

    it('health answers reachable true and locked false on a working store', async () => {
      const store = await makeStore();

      await expect(store.health()).resolves.toEqual({ reachable: true, locked: false });
    });
  });
}
