import type { SecretLevel } from '../../../../config/secret-stores.config';
import { BoundSecretStoreRegistry } from '../secret-store-registry';
import type { SecretValueStore } from '../secret-value-store';

/** For specs and the e2e app: the stores and bindings are given, not configured. */
export class StaticSecretStoreRegistry extends BoundSecretStoreRegistry {
  constructor(stores: SecretValueStore[], bindings: Partial<Record<SecretLevel, string>>) {
    super(stores, bindings);
  }
}
