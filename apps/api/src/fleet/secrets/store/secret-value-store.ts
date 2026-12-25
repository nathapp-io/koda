/** The keys every store accepts: lower case, digits, `/`, `_` and `-`, starting with a letter or digit. */
export const SECRET_STORE_KEY_PATTERN = /^[a-z0-9][a-z0-9/_-]{0,255}$/;

export interface SecretStoreHealth {
  reachable: boolean;
  locked: boolean;
}

export type SecretStoreFailure = 'unreachable' | 'locked' | 'denied';

/** Thrown by put/get/delete when the store cannot serve. `message` never holds a value or a token. */
export class SecretStoreUnavailableError extends Error {
  constructor(
    readonly storeId: string,
    readonly failure: SecretStoreFailure,
  ) {
    super(`secret store ${storeId} is ${failure}`);
    this.name = 'SecretStoreUnavailableError';
  }
}

/**
 * What a log line may say of a failed store call: the error's name and, for a store's own refusal, its fixed
 * failure word. Never the message, which is not trusted to be free of the value.
 */
export function describeStoreError(error: unknown): string {
  if (error instanceof SecretStoreUnavailableError) return `${error.name} (${error.failure})`;
  return error instanceof Error ? error.name : 'unknown';
}

export interface SecretValueStore {
  readonly id: string;
  /** The adapter behind the store, e.g. `memory`. */
  readonly kind: string;
  /** Optional ability: a separately locked area. Required by the high level. */
  readonly lockedArea: boolean;
  /** Overwrites an existing value. */
  put(key: string, value: string): Promise<void>;
  /** Answers null when the key is absent. */
  get(key: string): Promise<string | null>;
  /** No error when the key is absent. */
  delete(key: string): Promise<void>;
  /** Never throws. */
  health(): Promise<SecretStoreHealth>;
}

/** Every adapter calls this before it uses a key. The message does not echo the key. */
export function assertStoreKey(key: string): void {
  if (!SECRET_STORE_KEY_PATTERN.test(key)) {
    throw new Error('invalid secret store key');
  }
}
