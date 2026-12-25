import {
  assertStoreKey,
  SecretStoreUnavailableError,
  type SecretStoreFailure,
  type SecretStoreHealth,
  type SecretValueStore,
} from '../secret-value-store';

/** A `SecretValueStore` for specs, with a switch that makes it fail the way a real store does. */
export class InMemorySecretValueStore implements SecretValueStore {
  readonly kind = 'memory';
  readonly lockedArea: boolean;
  private readonly values = new Map<string, string>();
  private failure: SecretStoreFailure | null = null;

  constructor(
    readonly id: string,
    options: { lockedArea?: boolean } = {},
  ) {
    this.lockedArea = options.lockedArea ?? false;
  }

  setFailure(failure: SecretStoreFailure | null): void {
    this.failure = failure;
  }

  keys(): string[] {
    return [...this.values.keys()];
  }

  async put(key: string, value: string): Promise<void> {
    this.assertServes(key);
    this.values.set(key, value);
  }

  async get(key: string): Promise<string | null> {
    this.assertServes(key);
    return this.values.get(key) ?? null;
  }

  async delete(key: string): Promise<void> {
    this.assertServes(key);
    this.values.delete(key);
  }

  async health(): Promise<SecretStoreHealth> {
    return { reachable: this.failure !== 'unreachable', locked: this.failure === 'locked' };
  }

  private assertServes(key: string): void {
    assertStoreKey(key);
    if (this.failure) {
      throw new SecretStoreUnavailableError(this.id, this.failure);
    }
  }
}
