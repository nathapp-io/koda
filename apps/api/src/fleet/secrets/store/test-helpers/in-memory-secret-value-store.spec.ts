import { SecretStoreUnavailableError } from '../secret-value-store';
import { InMemorySecretValueStore } from './in-memory-secret-value-store';
import { describeSecretValueStoreContract } from './secret-value-store.contract';

describeSecretValueStoreContract('in-memory', () => new InMemorySecretValueStore('mem'));

describe('InMemorySecretValueStore', () => {
  const failureOf = (call: Promise<unknown>): Promise<unknown> =>
    call.then(
      () => undefined,
      (reason: unknown) => reason,
    );

  it('has the given id, the memory kind and no locked area by default', () => {
    const store = new InMemorySecretValueStore('mem');

    expect(store.id).toBe('mem');
    expect(store.kind).toBe('memory');
    expect(store.lockedArea).toBe(false);
    expect(new InMemorySecretValueStore('mem', { lockedArea: true }).lockedArea).toBe(true);
  });

  it('lists the stored keys', async () => {
    const store = new InMemorySecretValueStore('mem');
    await store.put('low/a', 'one');
    await store.put('low/b', 'two');
    await store.delete('low/a');

    expect(store.keys()).toEqual(['low/b']);
  });

  it.each(['unreachable', 'locked', 'denied'] as const)(
    'throws SecretStoreUnavailableError from put, get and delete when %s',
    async (failure) => {
      const store = new InMemorySecretValueStore('mem');
      store.setFailure(failure);

      for (const call of [store.put('low/a', 's3cr3t'), store.get('low/a'), store.delete('low/a')]) {
        const error = await failureOf(call);

        expect(error).toBeInstanceOf(SecretStoreUnavailableError);
        expect(error).toMatchObject({ storeId: 'mem', failure, message: `secret store mem is ${failure}` });
      }
      expect(store.keys()).toEqual([]);
    },
  );

  it.each([
    ['locked', { reachable: true, locked: true }],
    ['unreachable', { reachable: false, locked: false }],
    ['denied', { reachable: true, locked: false }],
  ] as const)('health reports a %s store without throwing', async (failure, health) => {
    const store = new InMemorySecretValueStore('mem');
    store.setFailure(failure);

    await expect(store.health()).resolves.toEqual(health);
  });

  it('serves again once the failure is cleared', async () => {
    const store = new InMemorySecretValueStore('mem');
    await store.put('low/a', 'value');
    store.setFailure('unreachable');
    store.setFailure(null);

    await expect(store.get('low/a')).resolves.toBe('value');
  });

  it('refuses a bad key even when the store is failing', async () => {
    const store = new InMemorySecretValueStore('mem');
    store.setFailure('locked');

    await expect(store.get('A')).rejects.toThrow('invalid secret store key');
  });

  it('accepts a key of 256 characters and refuses one of 257', async () => {
    const store = new InMemorySecretValueStore('mem');

    await expect(store.put('a'.repeat(256), 'value')).resolves.toBeUndefined();
    await expect(store.put('a'.repeat(257), 'value')).rejects.toThrow('invalid secret store key');
  });
});
